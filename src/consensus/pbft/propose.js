/*********************************************************************
 *
 * Copyright © 2025–2026 Dankest, LLC
 * Based on XChain Platform by Dankest, LLC – https://dankest.llc
 *
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * This file is part of XChain Platform. Licensed under the GNU Affero
 * General Public License v3.0 or later; see LICENSE.md. A commercial
 * license (without AGPL source-disclosure terms) is available -
 * contact legal@dankest.llc.
 *
 **********************************************************************
 *
 * XChain Hub - PBFT Consensus Engine: leader proposal
 *
 * The leader side of a config-change round: lock the snapshot, elect from it,
 * open the proposal and broadcast PRE_PREPARE.
 *
 * src/consensus/pbft.js installs every method below on Consensus.prototype,
 * non-enumerable like the class's own methods, so callers, stubs and the e2e
 * harness keep reaching them as consensus.<method>().
 *
 ********************************************************************/

'use strict';

const { PBFT_PRE_PREPARE } = require('./message_types.js');
const abandonRetry = require('./abandon_retry.js');
const { isNonMemberSnapshot } = require('./federation_round.js');
const { isSoleSelfFederation } = require('../federation.js');
const gateRegistry = require('../gate_registry.js');
const { hasNodeLocalParams } = require('../../hub/config_scope.js');
const { validateConfigBlobs } = require('../../hub/config_blob_schema.js');
const { getLogger } = require('../../observability');
const logger = getLogger();

const NEW_PROPOSAL_VIEW_RESET_GATE =
    'consensus/pbft/propose.NEW_PROPOSAL_VIEW_RESET_ACTIVATION';

// Refuse to broadcast hosts, ports or credentials: they describe this hub's own
// services, and a PRE_PREPARE carries its config to every peer verbatim.
function assertNoNodeLocalParams(config) {
    if (hasNodeLocalParams(config)) {
        throw new Error('Node-local config keys are never proposed through consensus');
    }
}

// The round's quorum mode and size from the locked snapshot, with the guards
// propose() applies between the snapshot lock and the leader election. It is
// synchronous on purpose: both of propose()'s awaits (the snapshot lock and the
// single-node apply) stay in propose() itself, so no extra microtask turn sits in
// front of PRE_PREPARE, where queued gossip could interleave with the round
// opening. Returns { applyDirect: true } for the single-node path, whose apply
// propose() awaits.
function proposeRoundQuorum(self, snapshot, weighted) {
    // Federation-split guard (fail closed). In a multi-hub federation, a null
    // snapshot means each hub would fall back to its own LOCAL validatorSet,
    // so two hubs could finalize the same config-change round over different
    // sets. Refuse to propose rather than split. Genuine single-host hubs
    // (not isFederated) have no peer to diverge from, so they keep the
    // existing fallback/single-node path below.
    if (self.isFederated() && !self.hasDeterministicSnapshot(snapshot)) {
        throw new Error('Consensus: refusing to PROPOSE config change without a deterministic ' +
            'validator snapshot (federated hub); indexer capability snapshot unavailable');
    }
    // Fall back to count mode when weighted is requested but no snapshot is
    // available (BTC indexer unreachable). An empty validator list makes
    // meetsStakeThreshold always false, stalling the round permanently.
    if (weighted && (!snapshot || !Array.isArray(snapshot.validators) || snapshot.validators.length === 0)) {
        logger.warn('Consensus: weighted mode requested but snapshot unavailable; falling back to count mode for this round');
        weighted = false;
    }
    let quorum = snapshot
        ? self.hub.capabilitySnapshot.getQuorum(snapshot)
        : self.getQuorum();
    if (weighted && quorum !== 0 && snapshot &&
        isSoleSelfFederation(snapshot.validators, self.selfPubkey())) quorum = 0;

    // Single-node fallback: no peers connected -> apply directly. But a
    // present-but-empty federation snapshot also yields quorum 0; applying
    // unilaterally there would let every hub commit a config change no quorum
    // ratified. Refuse and retry when the snapshot populates (leader twin of
    // the follower decline below).
    if (quorum === 0) {
        if (self.isEmptyFederationSnapshot(snapshot)) {
            throw new Error('Consensus: refusing to apply config change unilaterally over an EMPTY ' +
                'active-validator snapshot (block ' + snapshot.blockIndex + ', federated hub); ' +
                'will retry when the snapshot populates');
        }
        // Refuse a one-member snapshot that does not hold this hub: the sole member alone
        // may apply over it, and a non-member applying would commit a change no member ratified.
        if (isNonMemberSnapshot(self, snapshot)) {
            throw new Error('Consensus: refusing to apply config change unilaterally over a one-member ' +
                'active-validator snapshot (block ' + snapshot.blockIndex + ', federated hub) that does ' +
                'not hold this hub; will retry when the snapshot changes');
        }
        if (self.minValidators > 1) {
            logger.warn('Consensus: operating in single-node mode (MIN_VALIDATORS=' + self.minValidators + ' but quorum is 0)');
        }
        return { applyDirect: true };
    }
    return { weighted, quorum };
}

// The leader's round record. Built here rather than inline so the executor below
// stays inside the readability limit; every field is the one propose() set.
function buildLeaderProposal(self, ctx, resolve, reject) {
    let { config, snapshot, quorum, weighted, requestedBlockIndex, memberPubkeys } = ctx;
    return {
        config:   config,
        digest:   ctx.digest,
        view:     self.view,    // EQUIV: all 3 votes for this round sign (seq, view, digest)
        prepares: new Set(),
        commits:  new Set(),
        resolved: false,
        applied:  false,
        timer:    null,
        resolve:  resolve,
        reject:   reject,
        // Snapshot of the federation validator set at the BTC tip
        // at PROPOSE time. PREPARE/COMMIT checks read pending.quorum
        // so the entire round uses the same N even when on-chain
        // stake state drifts mid-round.
        snapshot:       snapshot || null,
        quorum:         quorum,
        // The REQUESTED tip, never snapshot.blockIndex. The
        // snapshot is already buried by HUB_SNAPSHOT_REORG_BUFFER, and a
        // follower buries whatever this envelope carries a second time,
        // so stamping the buried value locks followers at tip - 2*buffer
        // while the leader sits at tip - buffer. Different validator
        // sets, one round: quorum splits or stalls whenever the set
        // changed across that window.
        btcBlockHeight: snapshot ? requestedBlockIndex : null,
        // STAKE_WEIGHTED_QUORUM round? Carry the source-keyed validator
        // weights + parallel pubkey vote sets (the address Sets above stay
        // authoritative for the count path; these are consulted only when
        // weighted). One vote per staking source (DELEGATE v0 is additive).
        weighted:       !!weighted,
        validators:     self.normalizeValidators(snapshot, weighted),
        // The round's pinned leader-election population, carried
        // so every later leader question for this seq (view change, a
        // repeat PRE_PREPARE, NEW_VIEW) is answered from the set the
        // round was opened over rather than from the live peer set.
        memberPubkeys:  memberPubkeys || null,
        // Always allocated, in BOTH quorum modes. The count path tallies these
        // keys (see quorumMet): a sender addr is a self-asserted wire field, so
        // counting addrs let ONE authorized key forge a full quorum by naming N
        // of them, and left a chain-attributed validator uncountable because it
        // has no registry addr at all.
        preparePubkeys: new Set(),
        commitPubkeys:  new Set()
    };
}

// Elect the leader from the same population that sized the round's quorum, and
// consume this hub's next proposal slot whether or not it owns that slot.
function claimLeaderProposalSlot(self, snapshot, requestedBlockIndex, retryActive) {
    let memberPubkeys = self.memberPubkeySet(snapshot);
    // The proposal slot. Two rules keep the rotation live:
    //  1. Start past lastAppliedSeq, not just this.seq. Rounds applied as
    //     a follower advance lastAppliedSeq only, so a hub that has mostly
    //     followed would otherwise propose a seq every peer rejects as
    //     stale, with a leader resolved from that dead slot.
    //  2. Consume the slot even when the leader check refuses (the
    //     `this.seq = nextSeq` in BOTH branches below). If a refusal left
    //     this.seq untouched, every retry would resolve the SAME
    //     (seq, view) and elect the SAME leader: a hub that is not the
    //     rotation leader for that one slot could never propose again, no
    //     matter how often it tried (a permanent livelock, armed the moment
    //     the federation set becomes non-trivial). Consuming the slot moves
    //     each attempt one rotation step forward, so within |members|
    //     attempts the rotation reaches this hub. Skipped seqs are safe:
    //     followers accept any seq above lastAppliedSeq, and the follower
    //     identity guard evaluates the rotation at the CLAIMED seq.
    let nextSeq = Math.max(self.seq, self.lastAppliedSeq) + 1;
    const resetViewActive = gateRegistry.activeAt(NEW_PROPOSAL_VIEW_RESET_GATE,
        self.hub && self.hub.network, 'BTC', requestedBlockIndex, null);
    const leader = resetViewActive
        ? self.leaderAt(nextSeq, 0, memberPubkeys)
        : self.getLeader(nextSeq, memberPubkeys);
    if (leader && !self.isLeaderIdentity(leader, self.peerManager.validatorAddr, self.selfPubkey())) {
        self.seq = nextSeq;
        let error = new Error('Not the leader for seq ' + nextSeq + ' (leader: ' +
            (leader.addr || leader.pubkey) + ')');
        if (retryActive) error.configRetrySpan = retrySpan(self, memberPubkeys);
        throw error;
    }

    self.seq = nextSeq;
    return memberPubkeys;
}

function retrySpan(self, memberPubkeys) {
    if (memberPubkeys && memberPubkeys.size) return memberPubkeys.size;
    if (self.validatorSet && self.validatorSet.length) return self.validatorSet.length;
    const peers = self.peerManager && self.peerManager.getPeerStatus
        ? self.peerManager.getPeerStatus().filter(peer => peer.state === 'open').length : 0;
    return Math.max(1, peers + 1);
}

// One proposal call re-proposes after at most this many timed-out rounds; a
// second consecutive timeout means no quorum is reachable now.
const MAX_TIMEOUT_RETRIES = 1;

// A config committed on this hub after the abandoned round opened is ordered
// after it. Re-proposing the abandoned config at a later sequence would land
// the older value over that newer one, so the retry is refused instead.
function supersededError(seq) {
    return new Error('Consensus abandoned timed-out config seq ' + seq +
        ' and did not re-propose it: a later config committed on this hub while it was open; ' +
        're-submit the config if it is still wanted');
}

function assertNotSuperseded(self, retryState) {
    if (!retryState || !Number.isSafeInteger(retryState.appliedFloor)) return;
    if (self.lastAppliedSeq > retryState.appliedFloor) throw supersededError(retryState.abandonedSeq);
}

function retryProposal(self, config, error, retryState) {
    if (!Number.isSafeInteger(error.configRetrySpan)) throw error;
    const state = Object.assign({ retriesLeft: Math.max(1, error.configRetrySpan),
        timeoutRetriesLeft: MAX_TIMEOUT_RETRIES }, retryState);
    if (Number.isSafeInteger(error.abandonedSeq)) {
        if (state.timeoutRetriesLeft-- <= 0) throw error;
        state.abandonedSeq = error.abandonedSeq;
        state.appliedFloor = error.appliedFloor;
        state.retriesLeft = Math.max(1, error.configRetrySpan);
    }
    assertNotSuperseded(self, state);
    if (state.retriesLeft-- <= 0) throw error;
    return self.propose(config, state);
}

// The rejection for an expired leader round. Above the retry gate it carries the
// abandoned sequence and the applied sequence seen when the round opened, unless
// a later config already committed here, which ends the retry chain.
function leaderTimeoutError(self, proposal, ctx, retryActive) {
    const { seq, quorum } = ctx;
    const tally = ' (received ' + proposal.prepares.size + ' prepares, ' +
        proposal.commits.size + ' commits, need ' + quorum + ')';
    if (!retryActive) {
        self.initiateViewChange(seq, proposal.quorum, proposal.weighted, proposal.validators,
            proposal.memberPubkeys);
        return new Error('Consensus timeout for seq ' + seq + tally);
    }
    if (self.lastAppliedSeq > ctx.appliedAtOpen) return supersededError(seq);
    const error = new Error('Consensus abandoned timed-out config seq ' + seq + tally);
    error.configRetrySpan = retrySpan(self, proposal.memberPubkeys);
    error.abandonedSeq = seq;
    error.appliedFloor = ctx.appliedAtOpen;
    return error;
}

module.exports = {

    // Propose a config change. Returns a Promise that resolves when consensus is reached.
    async propose(config, retryState) {
        const retryActive = !!retryState || abandonRetry.active(this.hub && this.hub.network);
        assertNoNodeLocalParams(config);
        let { snapshot, weighted, requestedBlockIndex } = await this.lockSnapshot();
        assertNotSuperseded(this, retryState);
        validateConfigBlobs(config, this.hub.network, requestedBlockIndex);
        let round = proposeRoundQuorum(this, snapshot, weighted);
        if (round.applyDirect) {
            await this.applyConfig(config, requestedBlockIndex);
            return true;
        }
        let quorum = round.quorum;
        weighted = round.weighted;
        let memberPubkeys;
        try {
            memberPubkeys = claimLeaderProposalSlot(this, snapshot, requestedBlockIndex, retryActive);
        } catch (error) {
            if (!retryActive) throw error;
            return retryProposal(this, config, error, retryState);
        }
        let seq = this.seq;
        if (this.peerManager && typeof this.peerManager.authoringHeld === 'function' &&
                this.peerManager.authoringHeld()) {
            throw new Error('Cannot propose config seq ' + seq +
                ': this hub is not in the chain-effective signer set');
        }
        this.view = 0;
        let digest = this.digest(config);
        const attempt = openLeaderRound(this,
            { config, seq, digest, snapshot, quorum, weighted, requestedBlockIndex, memberPubkeys }, retryActive);
        if (!retryActive) return attempt;
        try { return await attempt; }
        catch (error) { return retryProposal(this, config, error, retryState); }
    }
};

// Open the round, broadcast PRE_PREPARE and arm its timeout. Above the retry gate
// an expired sequence is abandoned; below it the legacy view-change path remains.
function openLeaderRound(self, ctx, retryActive) {
    let { config, seq, digest } = ctx;
    const timeoutCtx = { seq, quorum: ctx.quorum, appliedAtOpen: self.lastAppliedSeq };
    return new Promise((resolve, reject) => {
        let proposal = buildLeaderProposal(self, ctx, resolve, reject);

        proposal.prepares.add(self.peerManager.validatorAddr);
        self.addSelfPubkey(proposal.preparePubkeys);

        self.pendingProposals.set(seq, proposal);

        // Set timeout for gated abandonment or legacy view change.
        proposal.timer = setTimeout(() => {
            if (!proposal.resolved) {
                proposal.resolved = true;
                self.pendingProposals.delete(seq);
                reject(leaderTimeoutError(self, proposal, timeoutCtx, retryActive));
            }
        }, self.timeout);

        // Broadcast PRE_PREPARE with the full config + the BTC block
        // height the leader snapshotted at, so followers can resolve the
        // same validator set at the same block boundary. `weighted` is a
        // hint only; followers re-derive it from the block height + network.
        self.peerManager.broadcast(PBFT_PRE_PREPARE, Object.assign({
            seq:            seq,
            view:           self.view,
            configDigest:   digest,
            config:         config,
            btcBlockHeight: proposal.btcBlockHeight,
            weighted:       proposal.weighted
        }, self.equivVote(seq, self.view, digest, proposal.btcBlockHeight)));

        // Check if we already have quorum (unlikely but handles edge case)
        self.checkPrepareQuorum(seq);
    });
}
