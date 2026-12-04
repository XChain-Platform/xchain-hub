/*********************************************************************
 *
 * Copyright © 2025-2026 Dankest, LLC
 * Based on XChain Platform by Dankest, LLC - https://dankest.llc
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
 * ANCHOR publisher - bundle publisher-attestation round
 *
 * The 2f+1 oracle_publish quorum attesting who earned a bundle's reward, carried
 * in the v0 tail so the indexer derives the reward instead of trusting a push.
 *
 ********************************************************************/

'use strict';

const crypto = require('crypto');
const { bftQuorumOrSingle } = require('../../lib/bft_quorum.js');
const { resolveQuorumNetwork } = require('../quorum_network.js');
const ValidatorIdentity = require('../../validators/identity.js');
const swq = require('../../consensus/stake_weighted_quorum.js');
const eq = require('../../consensus/equivocation_header.js');
const ar = require('../../consensus/gates/anchor_reward_gate.js');
const { ALLOWED_CHAINS } = require('../checkpoint_engine/constants.js');
const { XANCPUB_SIGN_REQ, XANCPUB_SIGN } = require('./constants.js');
const { getLogger } = require('../../observability');
const logger = getLogger();

// XANCPUB slots held in memory before the oldest is dropped; the durable
// consensus_state row still answers for a dropped slot.
const ATTEST_SLOT_MEMORY = 4096;
// consensus_state key prefix for one signed XANCPUB slot; the slot digest that
// follows keeps the key under the table's 64-character limit.
const ATTEST_SLOT_KEY_PREFIX = 'xancpub_slot:';

function sha256Hex(text){
    return crypto.createHash('sha256').update(String(text)).digest('hex');
}

module.exports = {

    // Publisher-attestation canonical (XANCPUB): the string the 2f+1 oracle_publish quorum
    // signs to ATTEST which validator earns the anchor reward. MUST be BYTE-IDENTICAL to the
    // indexer's Anchor._rewardCanonical (a divergence forks the derived reward row). The
    // amount is the FROZEN consensus constant (ar.ANCHOR_REWARD_AMOUNT, read from the twin
    // module, NOT the operator-tunable ANCHOR_REWARD_PER_PUBLISH env). The EQUIV wrapper uses
    // the bundle's NETWORK (b.network) like canonical/archiveCanonical, NOT this.network,
    // and a distinct 'XANCPUB|...' roundId gives the attestation its own equivocation family so
    // a validator that signs both the checkpoint root canonical and this reward attestation in
    // the same round is never falsely slashable.
    //
    // SIX positional fields, unchanged in COUNT from the retired per-chain form (D22):
    // slash.js reads snapshot_block at field index 3 for every XANCPUB family, so a
    // five-field bundle canonical would have made every bundle equivocation read
    // 'invalid: snapshot_block'. Field 2 is round_reference, which for a bundle IS the
    // snapshot block, hence the repeat.
    //
    //   XANCPUB|anchor_bundle|SNAPSHOT_BLOCK|SNAPSHOT_BLOCK|PUBLISHER|ANCHOR_REWARD_AMOUNT
    //
    // The roundId 'XANCPUB|bundle|NETWORK|SNAPSHOT_BLOCK' is disjoint from the archive
    // family ('XANCPUB|archive|...'), so the two can never equivocation-collide.
    attestationCanonical(b, publisher){
        let base = ['XANCPUB', 'anchor_bundle', String(b.snapshot_block),
                    String(b.snapshot_block), String(publisher || '').toLowerCase(),
                    ar.ANCHOR_REWARD_AMOUNT].join('|');
        if(eq.isEquivHeaderActive(b.snapshot_block, b.network)){
            let roundId = 'XANCPUB|bundle|' + b.network + '|' + b.snapshot_block;
            return eq.buildEquivCanonical(eq.ENGINE_TAGS.CHECKPOINT, roundId, 0, base);
        }
        return base;
    },

    async attestationSigningSet(b){
        // Catch the fail-closed resolve and return null, so the round abstains (met:false) and the
        // caller counts, logs and defers the bundle with nothing published, as for snapCount 0 below.
        // Scoped to the resolve call only, so an unrelated throw inside the round still surfaces.
        let signingSet;
        try {
            signingSet = await this.resolveCapabilitySet('oracle_publish', Number(b.snapshot_block), resolveQuorumNetwork(b, this.network));
        } catch(e){
            logger.warn('StateAnchorPublisher: oracle_publish set unresolvable at snapshot_block ' +
                         Number(b.snapshot_block) + ' (' + (e && e.message) + '); abstaining from the ' +
                         'publisher-attestation round (bundle deferred, nothing published, checkpoints stay pending)');
            return null;
        }
        return signingSet;
    },

    // Open the round on the wire and settle it: the leader's own signature is already in,
    // the followers verify the body against their own rows, and the timer resolves the
    // round met:false (the caller defers the bundle) if the quorum does not arrive.
    openAttestRound(b, publisher, canonical, quorum, weighted, signingSet, signatures, me, mySig){
        return new Promise((resolve) => {
            // Full {pubkey, source, weight} set so the stake-weighted tally can sum
            // distinct-source stake, identical to the archive round.
            let roundValidators = signingSet.map(v => ({ pubkey: v.pubkey, source: String(v.source != null ? v.source : ''), weight: String(v.amount != null ? v.amount : '0') }));
            // Preserve the truncation flag so the weighted reward quorum
            // (checkAttestQuorum via meetsStakeThreshold) fails closed on an over-cap
            // oracle_publish snapshot, identical to the archive round. Without this the
            // publisher-attestation quorum fail-OPENS on a truncated set, emitting a v0
            // whose reward the indexer would drop (stranded credit).
            if(signingSet.truncated === true) roundValidators.truncated = true;
            let round = {
                bundle: b, publisher, canonical, quorum, weighted, resolve,
                validators: roundValidators,
                signatures, done: false, timer: null
            };
            this._attestRound = round;
            round.timer = setTimeout(() => {
                if(this._attestRound === round && !round.done){
                    round.done = true;
                    this._attestRound = null;
                    logger.warn('StateAnchorPublisher: publisher-attestation round (bundle ' + b.network + ' @ ' +
                                 b.snapshot_block + ') timed out at ' + round.signatures.size + '/' + quorum +
                                 ' sigs; bundle deferred');
                    resolve({ met: false, sigs: Array.from(round.signatures, ([pubkey, sig]) => ({ pubkey, sig })) });
                }
            }, this.roundTimeoutMs);
            if(round.timer.unref) round.timer.unref();

            // The followers re-derive everything; the wire carries identity plus the BODY
            // they byte-match their own rebuild against (§2.5). `body` is the v0 with an
            // EMPTY attestation tail, which is exactly the part a follower can reproduce
            // from its own state_checkpoints rows before any signature exists.
            this.peerManager.broadcast(XANCPUB_SIGN_REQ, {
                network: String(b.network), snapshot_block: Number(b.snapshot_block),
                sections: b.sections.map(s => ({ chain: String(s.chain), block_index: Number(s.block_index),
                                                 checkpoint_seq: Number(s.checkpoint_seq) })),
                body: this.buildV7Payload(b.sections, publisher, []),
                publisher: publisher, sig_pubkey: me, sig: mySig
            });
            this.checkAttestQuorum();
        });
    },

    // Run the publisher-attestation round for a BUNDLE this hub is publishing (spec §2.5).
    // Resolves { met, sigs:[{pubkey,sig}], publisher } once a 2f+1 oracle_publish quorum
    // (stake-weighted at/above STAKE_WEIGHTED_QUORUM, else count) co-signs XANCPUB, or
    // { met:false } on timeout / short quorum. ONE round per bundle, where the retired
    // per-chain path ran one per row. The SIGNING/QUORUM set is resolved at the bundle's
    // snapshot_block, the SAME set the indexer (anchor_reward_derive.js) verifies the attestation
    // against, so the hub never collects a quorum the chain then rejects.
    // The oracle_publish set this round tallies against, or null when the snapshot is
    // unavailable and the round abstains (met:false, the caller defers the bundle).
    async runPublisherAttestationRound(b, publisher){
        if(!this.identity) return { met: false, sigs: [] };
        let signingSet = await this.attestationSigningSet(b);
        if(!signingSet) return { met: false, sigs: [] };
        let signingPubkeys = signingSet.map(v => v.pubkey);
        let snapCount      = signingPubkeys.length;
        let weighted       = swq.isStakeWeightedQuorumActive(Number(b.snapshot_block), resolveQuorumNetwork(b, this.network));   // gate on the RECORD network to match the indexer
        let quorum         = bftQuorumOrSingle(snapCount, 1);   // majority-floored BFT quorum

        let me        = this.identity.getPubkeyHex().toLowerCase();
        let canonical = this.attestationCanonical(b, publisher);

        // An UNRESOLVED (empty) signing set is not a quorum of one: abstain. The rest of
        // this file fails closed on an unresolved set, and the two resolvers used across
        // one round can legitimately disagree (getActiveOraclePublishPubkeys reads the
        // capability snapshot, resolveCapabilitySet may take the weighted one), so a
        // hub can pass the eligible.length fail-closed gate in publishPendingCheckpoints
        // and still resolve snapCount 0 here. Self-attesting on that would emit a v0
        // carrying one signature that every indexer rejects (it resolves a non-empty set),
        // while THIS hub banks and archives an anchor reward no live indexer credits: the
        // live-vs-recovered ledger fork the reward gates exist to prevent. Abstaining
        // defers the bundle to a later cycle, which recovers; self-attesting diverges.
        if(snapCount === 0){
            logger.warn('StateAnchorPublisher: unresolved oracle_publish set at snapshot_block ' +
                         Number(b.snapshot_block) + '; abstaining from the publisher-attestation round ' +
                         '(bundle deferred, nothing published) rather than self-attesting');
            return { met: false, sigs: [] };
        }
        // The publisher must itself hold oracle_publish at snapshot_block, or the indexer
        // drops the reward (PUBLISHER must be in the verified set). Return met:false (the
        // caller defers the bundle) rather than emit one whose reward can never be credited.
        if(!signingPubkeys.includes(me) ||
           this.abstainWithoutPeers(snapCount, b.snapshot_block, 'publisher-attestation round (bundle deferred)'))
            return { met: false, sigs: [] };

        // One XANCPUB signature per slot: a hub that already co-signed another
        // publisher here would hand the indexer a slashable publisher-only pair, so
        // it abstains and the caller defers the bundle (see claimAttestSlot).
        if(!(await this.claimAttestSlot(canonical))) return { met: false, sigs: [] };
        let mySig = this.identity.sign(canonical);
        let signatures = new Map();
        signatures.set(me, mySig);

        // Genuine single-node set (snapCount === 1, membership proven above): the
        // publisher's own attestation IS the quorum.
        if(snapCount <= 1)
            return { met: true, sigs: [{ pubkey: me, sig: mySig }], publisher: publisher };
        return await this.openAttestRound(b, publisher, canonical, quorum, weighted, signingSet, signatures, me, mySig);
    },

    checkAttestQuorum(){
        let round = this._attestRound;
        if(!round || round.done) return;
        let met = round.weighted
            ? swq.meetsStakeThreshold(round.validators, round.signatures.keys())
            : (round.signatures.size >= round.quorum);
        if(!met) return;
        round.done = true;
        if(round.timer){ clearTimeout(round.timer); round.timer = null; }
        this._attestRound = null;
        round.resolve({ met: true, sigs: Array.from(round.signatures, ([pubkey, sig]) => ({ pubkey, sig })), publisher: round.publisher });
    },

    // Follower: co-sign the BUNDLE publisher attestation ONLY when the proposer is the
    // legitimately rank-unlocked publisher of a bundle that BYTE-MATCHES the one we
    // rebuild from our own state_checkpoints rows, and we ourselves hold oracle_publish
    // at its snapshot_block. The frozen amount is enforced implicitly: we rebuild the
    // canonical with ar.ANCHOR_REWARD_AMOUNT, so a wire-supplied amount can never be
    // co-signed. Resolves true only after co-signing, every decline resolves falsy,
    // and the fold-archive hook gates its own co-sign on that verdict.
    async handleAttestSignReq(envelope){
        let d = envelope.data;
        if(!this.identity || !d || !Array.isArray(d.sections) || d.sections.length === 0) return;
        let network       = String(d.network || '');
        let snapshotBlock = Number(d.snapshot_block);
        if(!network || !Number.isFinite(snapshotBlock)) return;
        let myPubkey  = this.identity.getPubkeyHex().toLowerCase();
        let sender    = String(d.sig_pubkey || '').toLowerCase();
        if(sender === myPubkey) return;
        // The publisher attests ITSELF: the proposer must be the rewarded publisher, or it
        // is binding a pubkey it is not entitled to.
        let publisher = String(d.publisher || '').toLowerCase();
        const sectionChains = d.sections.map(s => s && typeof s === 'object' ? String(s.chain) : null);
        if(publisher !== sender || sectionChains.includes(null) || sectionChains.length > ALLOWED_CHAINS.length ||
           new Set(sectionChains).size !== sectionChains.length) return;
        // The BUNDLE publisher election runs over oracle_publish @ snapshot_block; the proposer's
        // rank is checked once our own rows are read below, since the ladder ages from the
        // oldest content they owe. Ranks unlock with block age, unbounded; the selector match
        // below pins the tip.
        let eligible = await this.getActiveOraclePublishPubkeys(snapshotBlock);
        if(eligible.length === 0) return;
        // Only co-sign if WE hold oracle_publish at snapshot_block, or the indexer would drop
        // our attestation signature anyway (same gate the archive follower applies).
        if(!eligible.includes(myPubkey) || !eligible.includes(sender)) return;
        const canonical = this.attestationCanonical({ network: network, snapshot_block: snapshotBlock }, publisher);
        if(!ValidatorIdentity.verify(canonical, String(d.sig || ''), sender)) return;

        // THE byte-match (§2.5). Rebuild every announced section from OUR OWN
        // state_checkpoints row and rebuild the bundle body with the 2.1 ordering rules.
        // One rebuild covers every claim the wire makes at once: hashes, roots, per-section
        // seq and snapshot block, the section set, the MAX snapshot block, and both sorts.
        // A reorg-superseded row, a missing section, an extra section or a single flipped
        // hex digit all fail here.
        let mine = [];
        for(let sec of d.sections){
            let local = await this.db.getStateCheckpointByChain(String(sec.chain), network, Number(sec.block_index), Number(sec.checkpoint_seq));
            if(!local || local.length === 0) return;                       // we cannot vouch for a section we do not hold
            if(local[0].anchor_txid != null) return;                       // already anchored: a second publisher must not earn the reward
            mine.push(local[0]);
        }
        // The ladder check runs for EVERY set size: a single-member set must still bind
        // sender === eligible[0] (rank 0), or any current member could impersonate the
        // sole elected publisher. Age counts from the oldest content our rows owe.
        if(!(await this.bundleSenderUnlocked(network, snapshotBlock, eligible, sender, mine))){
            logger.warn('StateAnchorPublisher: declining XANCPUB co-sign for ' + network + ' @ ' + snapshotBlock +
                        ': reason=publisher_rank_locked publisher=' + sender);
            return;
        }
        if(!(await this.sectionsAreSelectorRows(network, snapshotBlock, mine))) return;
        if(this.buildV7Payload(mine, publisher, []) !== String(d.body || '')) return;
        // The proposer's own SNAPSHOT_BLOCK claim has to be the one our rows produce, or
        // the canonical we co-sign would name a block the bundle does not commit to.
        if(mine.reduce((m, r) => Math.max(m, Number(r.snapshot_block)), 0) !== snapshotBlock) return;
        // Co-sign through the slot latch: a failover can propose a second publisher here.
        return await this.coSignBundleAttestation(network, snapshotBlock, myPubkey, canonical);
    },

    // True when every section is the row this hub's own bundle selector would publish for
    // its chain: the newest anchor-eligible unanchored checkpoint. An older unanchored seq is
    // superseded and never anchored, so a bundle built on one is declined, with a warning.
    async sectionsAreSelectorRows(network, snapshotBlock, rows){
        let eligible;
        try {
            eligible = await this.findAnchorEligibleSections();
        } catch(err){
            logger.warn('StateAnchorPublisher: declining XANCPUB co-sign for ' + network + ' @ ' + snapshotBlock +
                        ': the bundle selector could not be read (' + (err && err.message) + ')');
            return false;
        }
        let newest = new Map();
        for(let r of (eligible || [])) if(String(r.network) === network) newest.set(String(r.chain), r);
        for(let row of rows){
            let sel = newest.get(String(row.chain));
            if(sel && Number(sel.block_index) === Number(row.block_index) &&
               Number(sel.checkpoint_seq) === Number(row.checkpoint_seq)) continue;
            logger.warn('StateAnchorPublisher: declining XANCPUB co-sign for ' + network + ' @ ' + snapshotBlock +
                        ': section ' + row.chain + ' seq ' + row.checkpoint_seq + ' is not the newest eligible ' +
                        'unanchored checkpoint here (' + (sel ? 'selector holds seq ' + sel.checkpoint_seq : 'none') + ')');
            return false;
        }
        return true;
    },

    // Broadcast this hub's XANCPUB co-signature unless it already signed a different
    // publisher in the slot: rank-unlocked failover can propose one at the same
    // snapshot_block. Resolves true only after co-signing, falsy on a refusal.
    async coSignBundleAttestation(network, snapshotBlock, myPubkey, canonical){
        if(!(await this.claimAttestSlot(canonical))) return;
        this.peerManager.broadcast(XANCPUB_SIGN, { network: network, snapshot_block: snapshotBlock,
                                                  sig_pubkey: myPubkey, sig: this.identity.sign(canonical) });
        return true;
    },

    // The equivocation slot a header-carrying canonical signs into: its literal
    // prefix through the `||` key/content boundary, which is exactly what both
    // messages of a SLASH proof must share. Null for a headerless canonical.
    attestSlotOf(canonical){
        let text = String(canonical);
        if(!text.startsWith('EQUIV|')) return null;
        let end = text.indexOf('||');
        return end < 0 ? null : text.slice(0, end + 2);
    },

    // Claim the right to sign an XANCPUB `canonical`: true for an unsigned slot and
    // for the payload already signed there, false for a DIFFERENT payload in a slot
    // this hub signed, in this process or (via consensus_state) before a restart.
    // The indexer slashes two signatures in one slot that differ only in the
    // publisher, so the refusal costs the failed-over round its quorum (bundle
    // deferred, archive count-0 tail) and never costs a bond. The memory entry is
    // set before the first await, so two concurrent requests cannot both pass.
    async claimAttestSlot(canonical){
        let slot = this.attestSlotOf(canonical);
        if(slot === null) return true;
        let digest = sha256Hex(canonical);
        let slots = this._attestSlots || (this._attestSlots = new Map());
        let held = slots.get(slot);
        if(held && held.digest !== digest) return this.refuseSecondAttestation(slot, held);
        if(held) return (await held.stored) === digest;
        let entry = { digest, stored: null, refused: false };
        entry.stored = this.persistAttestSlot(slot, digest);
        slots.set(slot, entry);
        while(slots.size > ATTEST_SLOT_MEMORY) slots.delete(slots.keys().next().value);
        let stored = await entry.stored;
        if(stored === digest) return true;
        // A failed write (null) frees the slot for a later retry; a different stored
        // payload, signed before a restart, becomes the slot's memory entry.
        if(slots.get(slot) === entry) slots.delete(slot);
        if(stored === null) return false;
        let prior = { digest: stored, stored: Promise.resolve(stored), refused: false };
        slots.set(slot, prior);
        return this.refuseSecondAttestation(slot, prior);
    },

    // First writer wins in consensus_state: returns the payload digest the slot's
    // row holds after the insert, or null when the row cannot be written or read,
    // which fails the claim closed.
    async persistAttestSlot(slot, digest){
        let key = ATTEST_SLOT_KEY_PREFIX + sha256Hex(slot).slice(0, 48);
        try {
            await this.db.createConsensusStateIfAbsent(key, digest);
            let rows = await this.db.findConsensusState(key);
            let stored = rows && rows.length ? String(rows[0].value || '') : '';
            if(!stored) throw new Error('consensus_state row ' + key + ' absent after insert');
            return stored;
        } catch(e){
            logger.error('StateAnchorPublisher: cannot record the XANCPUB slot ' + slot +
                         ' (' + (e && e.message) + '); not signing it until the record succeeds');
            return null;
        }
    },

    // Log a refused second payload once per slot and count every refusal.
    refuseSecondAttestation(slot, held){
        this._attestSlotRefusals = (this._attestSlotRefusals || 0) + 1;
        if(!held.refused){
            held.refused = true;
            logger.error('StateAnchorPublisher: SECOND XANCPUB PAYLOAD in slot ' + slot + ': this hub ' +
                         'already signed a different publisher there and refuses this one. Two ' +
                         'signatures in one slot differing in the publisher are slashable.');
        }
        return false;
    },

    async handleAttestSign(envelope){
        let d = envelope.data;
        let round = this._attestRound;
        if(!round || round.done || !d) return;
        // Match the active round by bundle identity (network/snapshot_block), the same
        // pair the election key and the canonical are built from.
        if(String(d.network) !== String(round.bundle.network) ||
           Number(d.snapshot_block) !== Number(round.bundle.snapshot_block)) return;
        let pubkey = String(d.sig_pubkey || '').toLowerCase();
        if(!round.validators.some(v => v.pubkey === pubkey)) return;
        if(!ValidatorIdentity.verify(round.canonical, String(d.sig || ''), pubkey)) return;
        round.signatures.set(pubkey, String(d.sig));
        this.checkAttestQuorum();
    }

};
