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
 * XChain Hub - PRICE batch-signing round: the leader side
 *
 * Assembling one window's canonical bytes, sizing the quorum from the
 * price-capable set AT THE BATCH ANCHOR (the same set and anchor the indexer
 * resolves the wire against), and holding the round open until that quorum
 * co-signs or the timeout expires. A round that falls short returns met:false
 * and the window stays unpublished for a later leader to re-propose.
 *
 ********************************************************************/

'use strict';

const swq = require('../../consensus/stake_weighted_quorum.js');
const { bftQuorumOrSingle } = require('../../lib/bft_quorum.js');
const { PRICE_BATCH_MAX_ROUND_COUNT } = require('../../price_batch_compression.js');
const { getLogger } = require('../../observability');
const logger = getLogger();

async function resolveBatchSigningSet(anchor, first, last) {
    try {
        return await this.resolvePriceSet(anchor);
    } catch(e){
        logger.warn('OracleBatchSigner: price capability set unresolvable at anchor ' + anchor +
                    ' (' + (e && e.message) + '); no batch for window [' + first + ',' + last + ']');
        return null;
    }
}

async function prepareBatchCanonical(first, last, anchor, rounds, signingSet, me, exempt) {
    const held = await this.fillWindowGaps(first, last, rounds, signingSet, me, exempt);
    if(held === null){
        logger.warn('OracleBatchSigner: window [' + first + ',' + last + '] has a round a hub finalized ' +
                    'that this proposal lacks; window skipped');
        return null;
    }
    const canonical = this.leaderCanonical(first, last, anchor, rounds);
    if(canonical === null) return null;
    const missing = this.missingProposalRounds(held, rounds);
    if(missing.length){
        logger.warn('OracleBatchSigner: window [' + first + ',' + last + '] is missing round(s) ' +
                    missing.join(',') + ' immediately before signing; window skipped');
        return null;
    }
    return canonical;
}

module.exports = {

    // ---------------------------------------------------------------- leader

    // Run the batch-signing round for a window THIS hub is publishing.
    //
    // `rounds` is the canonical builder's input shape,
    // [{ round, timestamp, btcBlockHeight, pairs:[{pair|coinPair, price}] }].
    //
    // Resolves { met, sigs:[{pubkey,sig}], firstRound, lastRound, btcBlockHeight,
    // canonical } once a BFT quorum of the price-capable set AT THE BATCH ANCHOR
    // has co-signed, or { met:false } on timeout / short quorum / an unresolvable
    // set. On met:false the caller publishes NOTHING for this window: the sigs
    // collected so far are returned for observability only, never for a wire.
    async collectBatchSignatures(firstRound, lastRound, btcBlockHeight, rounds, exempt){
        const first = parseInt(firstRound), last = parseInt(lastRound), anchor = parseInt(btcBlockHeight);
        let empty  = { met: false, sigs: [], firstRound: first, lastRound: last, btcBlockHeight: anchor };

        if(this._stopped) return empty;
        if(!Number.isFinite(first) || !Number.isFinite(last) || !Number.isFinite(anchor) ||
           first < 0 || last < first) return empty;
        if(!Array.isArray(rounds) || rounds.length === 0 || rounds.length > PRICE_BATCH_MAX_ROUND_COUNT) return empty;
        if(!this.identity) return empty;

        let exemptInside = exempt instanceof Set
            ? Array.from(exempt).filter(n => Number.isFinite(n) && n >= first && n <= last)
            : [];
        if(exemptInside.length > 0){
            logger.warn('OracleBatchSigner: window [' + first + ',' + last + '] spans landed round(s) ' +
                         exemptInside.sort((a, b) => a - b).join(',') + '; window must be split before signing');
            return empty;
        }

        this.stats.batchSignRounds++;

        const signingSet = await resolveBatchSigningSet.call(this, anchor, first, last);
        if(this._stopped || signingSet === null) return empty;

        const me = this.leaderInSigningSet(signingSet, anchor, first, last);
        if(me === null || this.peerlessMultiMemberSet(signingSet, anchor, first, last)) return empty;
        const snapCount = signingSet.length;

        const canonical = await prepareBatchCanonical.call(
            this, first, last, anchor, rounds, signingSet, me, exempt);
        if(this._stopped || canonical === null) return empty;
        const claim = this.claimBatchSignature(canonical, anchor);
        if(claim !== true && !(await claim)) return empty;
        if(this._stopped) return empty;

        const mySig      = this.identity.sign(canonical);
        const signatures = new Map();
        signatures.set(me, mySig);

        // Genuine single-member set (membership proven above): this hub's own
        // signature IS the quorum, matching bftQuorumOrSingle's single-node bypass.
        if(snapCount <= 1){
            this.stats.batchSignQuorums++;
            return { met: true, sigs: [{ pubkey: me, sig: mySig }],
                     firstRound: first, lastRound: last, btcBlockHeight: anchor, canonical: canonical };
        }

        return await this.openSignRound({ first, last, anchor, canonical, signingSet, snapCount,
                                          signatures, rounds });
    },

    // True, with a warning, when a multi-member set has no peer manager: it can never
    // reach quorum, so the window publishes nothing rather than a lone-signature batch.
    peerlessMultiMemberSet(signingSet, anchor, first, last){
        if(signingSet.length <= 1 || this.peerManager) return false;
        logger.warn('OracleBatchSigner: no peer manager for a ' + signingSet.length + '-member price set at anchor ' +
                     anchor + '; no batch for window [' + first + ',' + last + ']');
        return true;
    },

    // Fill a proposal across the WINDOW's bounds before the publisher packs, anchors or
    // splits it. collectBatchSignatures only fills inside the span the caller already
    // holds, and that span is derived from the held rounds themselves, so a leader that
    // restarted inside its own window (holding only its first rounds, or only its last)
    // would propose a narrowed range: every co-signer re-derives that same narrowed
    // range and signs it, and the rounds its peers finalized while it was down are
    // never published by anyone. `exempt` names rounds that need no filling because the
    // chain already carries them. Locally proven landed copies are added to that
    // set so the publisher can split the remaining proposal around them.
    //
    // Resolves true when `rounds` now holds every round any reachable hub finalized in
    // [first, last] (filled in place, ascending), false when it cannot be shown, which
    // the caller treats as "withhold and retry", never as "publish what is held".
    async fillWindowBounds(firstRound, lastRound, rounds, btcBlockHeight, exempt){
        let first  = parseInt(firstRound);
        let last   = parseInt(lastRound);
        let anchor = parseInt(btcBlockHeight);
        if(this._stopped || !Number.isFinite(first) || !Number.isFinite(last) || !Number.isFinite(anchor) ||
           first < 0 || last < first) return false;
        if(!Array.isArray(rounds) || rounds.length === 0) return false;
        // Peers drop a fill request wider than one batch can carry, so asking would only
        // time out; such a window is packed into several wires and each one keeps the
        // in-span fill collectBatchSignatures already runs.
        if((last - first + 1) > PRICE_BATCH_MAX_ROUND_COUNT) return true;
        if(!this.identity) return false;
        let signingSet;
        try {
            signingSet = await this.resolvePriceSet(anchor);
        } catch(e){
            logger.warn('OracleBatchSigner: price capability set unresolvable at anchor ' + anchor +
                         ' (' + (e && e.message) + '); cannot fill window [' + first + ',' + last + ']');
            return false;
        }
        if(this._stopped) return false;
        if(signingSet.length === 0) return false;
        const me = this.identity.getPubkeyHex().toLowerCase();
        let held = await this.fillWindowGaps(first, last, rounds, signingSet, me, exempt);
        if(held === null || this._stopped) return false;
        // Filling can reveal a later tail anchor with a different capability set.
        // Resolve that final set once, require this leader there, and give its members
        // one bounded chance to fill anything the preliminary set could not establish.
        const finalAnchor = parseInt(rounds[rounds.length - 1].btcBlockHeight);
        const finalSet = finalAnchor === anchor ? signingSet : await resolveBatchSigningSet.call(this, finalAnchor, first, last);
        if(finalSet === null || this._stopped) return false;
        const finalMe = this.leaderInSigningSet(finalSet, finalAnchor, first, last);
        if(finalMe === null || this.peerlessMultiMemberSet(finalSet, finalAnchor, first, last)) return false;
        const initialKeys = signingSet.map(v => v.pubkey).join(','), finalKeys = finalSet.map(v => v.pubkey).join(',');
        if(initialKeys !== finalKeys) held = await this.fillWindowGaps(first, last, rounds, finalSet, finalMe, exempt);
        return held !== null;
    },

    // Add every missing round finalized here or by an answering peer to the proposal
    // in place. Returns the numbers the proposal must hold, or null when a peer-held
    // round cannot be obtained. A round no answering hub holds is a legitimate absence,
    // and so is one in `exempt` or one this hub holds only as a landed batch's copy:
    // both are already on chain, and the latter's anchor is not recoverable here.
    async fillWindowGaps(first, last, rounds, signingSet, me, exempt){
        let held = new Set(rounds.map(r => parseInt(r.round)));
        let gaps = new Set();
        for(let n = first; n <= last; n++) if(!held.has(n) && !(exempt && exempt.has(n))) gaps.add(n);
        if(gaps.size === 0) return held;

        let local;
        try {
            local = await this.deriveWindow(first, last);
        } catch(e){
            return null;
        }
        for(let r of local){
            let n = parseInt(r.round);
            if(!gaps.has(n)) continue;
            if(r.batchSourced){
                gaps.delete(n);
                if(exempt instanceof Set) exempt.add(n);
                continue;
            }
            let { batchSourced, ...proposalRound } = r;
            rounds.push(proposalRound);
            held.add(n);
            gaps.delete(n);
        }
        if(gaps.size > 0 && !(await this.fillFromPeers(first, last, gaps, signingSet, me, rounds, held))) return null;
        rounds.sort((a, b) => parseInt(a.round) - parseInt(b.round));
        return held;
    },

    // Ask the price-capable peers for the remaining gaps. A single peer cannot choose
    // content or claim a round exists: f+1 matching answers include an honest peer.
    async fillFromPeers(first, last, gaps, signingSet, me, rounds, held){
        let quorum = bftQuorumOrSingle(signingSet.length, 1);
        if(quorum <= 1) return true;
        if(!this.peerManager) return false;

        let peers  = signingSet.map(v => v.pubkey).filter(pk => pk !== me);
        let threshold = Math.floor((signingSet.length - 1) / 3) + 1;
        let answer = await this.openFillRound({ first, last, gaps, peers, quorum, threshold });
        for(let [n, r] of answer.found){
            rounds.push(r);
            held.add(n);
            gaps.delete(n);
        }
        if(gaps.size > 0 && answer.responders.size < quorum - 1) return false;
        return Array.from(gaps).every(n => (answer.claims.get(n) || new Set()).size < threshold);
    },

    // A quorum may establish absence immediately. Conflicting claims remain open until
    // every peer answers or timeout, so arrival order cannot choose the proposal.
    openFillRound({ first, last, gaps, peers, quorum, threshold }){
        return new Promise((resolve) => {
            let found = new Map();
            let claims = new Map();
            if(this._stopped){ resolve({ found, claims, responders: new Set() }); return; }
            let versions = new Map();
            let needed = Math.max(0, quorum - 1);
            let round = { first, last, gaps, peers: new Set(peers), responders: new Set(),
                          found, claims, versions, needed, threshold };
            let finish = () => {
                if(this._fillRound !== round) return;
                clearTimeout(round.timer);
                this._fillRound = null;
                resolve({ found, claims, responders: round.responders });
            };
            round.finish = finish;
            round.timer = setTimeout(finish, this.fillTimeoutMs);
            if(round.timer.unref) round.timer.unref();
            this._fillRound = round;
            if(needed === 0){ finish(); return; }
            this.peerManager.broadcast(this.constructor.XPRICEB_FILL_REQ,
                { first_round: first, last_round: last });
        });
    },

    // Count one claim per peer and accept only f+1 byte-identical canonical rounds.
    async handleFill(envelope){
        let d     = envelope.data;
        let round = this._fillRound;
        if(!round || !d) return;
        if(parseInt(d.first_round) !== round.first || parseInt(d.last_round) !== round.last) return;
        let sender = String(envelope.sig_pubkey || '').toLowerCase();
        if(!round.peers.has(sender) || round.responders.has(sender)) return;
        round.responders.add(sender);
        for(let value of (Array.isArray(d.held) ? d.held : [])){
            let n = parseInt(value);
            if(!round.gaps.has(n)) continue;
            if(!round.claims.has(n)) round.claims.set(n, new Set());
            round.claims.get(n).add(sender);
        }
        for(let r of (Array.isArray(d.rounds) ? d.rounds : [])){
            let n = parseInt(r && r.round);
            if(!round.gaps.has(n) || !Array.isArray(r.pairs)) continue;
            let kept = { round: n, timestamp: parseInt(r.timestamp),
                         btcBlockHeight: parseInt(r.btcBlockHeight), pairs: r.pairs };
            if(r.admitBlocks !== undefined && r.admitBlocks !== null) kept.admitBlocks = r.admitBlocks;
            let canonical;
            try { canonical = this.canonical(n, n, kept.btcBlockHeight, [kept]); }
            catch(e){ continue; }
            let key = Buffer.isBuffer(canonical) ? canonical.toString('hex') : String(canonical);
            if(!round.claims.has(n)) round.claims.set(n, new Set());
            round.claims.get(n).add(sender);
            if(!round.versions.has(n)) round.versions.set(n, new Map());
            let versions = round.versions.get(n);
            if(!versions.has(key)) versions.set(key, { value: kept, responders: new Set() });
            let version = versions.get(key);
            version.responders.add(sender);
            if(version.responders.size >= round.threshold) round.found.set(n, version.value);
        }
        let decided = round.responders.size >= round.needed && Array.from(round.gaps).every(n =>
            round.found.has(n) || !round.claims.has(n));
        if(decided || round.responders.size >= round.peers.size) round.finish();
    },

    missingProposalRounds(required, rounds){
        let present = new Set(rounds.map(r => parseInt(r && r.round)));
        return Array.from(required).filter(n => !present.has(n)).sort((a, b) => a - b);
    },

    // The ONE canonical builder's bytes for this window, or null when the engine that
    // owns it is not up. Every caller treats null as "no batch for this window".
    leaderCanonical(first, last, anchor, rounds){
        try {
            return this.canonical(first, last, anchor, rounds);
        } catch(e){
            logger.warn('OracleBatchSigner: cannot build the batch canonical for window [' + first + ',' + last +
                         '] (' + (e && e.message) + '); no batch for this window');
            return null;
        }
    },

    // This hub's own pubkey when it may lead this round, null when it may not.
    //
    // An unresolved (empty) set is not a quorum of one. Self-signing there would
    // emit a wire carrying a single signature that every indexer rejects, because
    // the indexer resolves a non-empty set at the same anchor. Withhold instead:
    // the rounds are still in the buffer and a later window re-proposes them.
    leaderInSigningSet(signingSet, anchor, first, last){
        let signingPubkeys = signingSet.map(v => v.pubkey);
        let me             = this.identity.getPubkeyHex().toLowerCase();
        if(signingPubkeys.length === 0){
            logger.warn('OracleBatchSigner: zero price-capable validators at anchor ' + anchor +
                         '; withholding the batch for window [' + first + ',' + last + ']');
            return null;
        }
        // This hub must itself hold `price` at the anchor, or its own signature is
        // not counted by the verifier and the quorum arithmetic above is fiction.
        if(!signingPubkeys.includes(me)) return null;
        return me;
    },

    // Broadcast the request and hold the round open. Deliberately synchronous down to
    // the Promise executor: the request must leave in the same turn the round is
    // registered, or a fast peer's XPRICEB_SIGN arrives before there is a round to
    // count it against.
    openSignRound({ first, last, anchor, canonical, signingSet, snapCount, signatures, rounds }){
        return new Promise((resolve) => {
            if(this._stopped){
                resolve({ met: false, sigs: [], firstRound: first, lastRound: last,
                          btcBlockHeight: anchor });
                return;
            }
            let weighted = swq.isStakeWeightedQuorumActive(anchor, this.network);
            let quorum   = bftQuorumOrSingle(snapCount, 1);
            let roundValidators = signingSet.map(v => ({
                pubkey: v.pubkey,
                source: String(v.source != null ? v.source : ''),
                weight: String(v.amount != null ? v.amount : '0')
            }));
            // Carry the truncation flag through so meetsStakeThreshold fails CLOSED on
            // an over-cap snapshot, identical to the XANCPUB rounds. Without it a
            // truncated set under-counts total stake and a stake-evicted minority
            // could clear the 2/3 bar here while the indexer's own check rejects it.
            if(signingSet.truncated === true) roundValidators.truncated = true;

            let round = {
                first, last, anchor, canonical, quorum, weighted, resolve,
                validators: roundValidators,
                signatures, done: false, timer: null
            };
            this._signRound = round;
            round.timer = setTimeout(() => {
                if(this._signRound === round && !round.done){
                    round.done = true;
                    this._signRound = null;
                    this.stats.batchSignTimeouts++;
                    logger.warn('OracleBatchSigner: batch-signing round for window [' + first + ',' + last +
                                 '] at anchor ' + anchor + ' timed out at ' + round.signatures.size + '/' +
                                 quorum + ' sigs; window stays unpublished');
                    resolve({ met: false, sigs: Array.from(round.signatures, ([pubkey, sig]) => ({ pubkey, sig })),
                              firstRound: first, lastRound: last, btcBlockHeight: anchor });
                }
            }, this.signTimeoutMs);
            if(round.timer.unref) round.timer.unref();

            // The request carries the exact canonical INPUT, not the canonical bytes:
            // peers must rebuild those from their own state, and shipping the bytes
            // would invite a peer to sign what it was handed.
            this.peerManager.broadcast(this.constructor.XPRICEB_SIGN_REQ, {
                first_round:      first,
                last_round:       last,
                btc_block_height: anchor,
                rounds:           rounds
            });
            this.checkSignQuorum();
        });
    },

};
