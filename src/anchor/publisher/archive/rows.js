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
 * ANCHOR publisher - archived row shapes
 *
 * The canonical forms of an archived match, call and checkpoint, the quorum check
 * over their signatures, the batch sequence and the crc32 the archive commits to.
 *
 ********************************************************************/

'use strict';

const zlib = require('zlib');
const crypto = require('crypto');
const { bftQuorumOrSingle } = require('../../../lib/bft_quorum.js');
const ValidatorIdentity = require('../../../validators/identity.js');
const swq = require('../../../consensus/stake_weighted_quorum.js');
const eq = require('../../../consensus/equivocation_header.js');
const revive = require('../../../consensus/cross_chain/revive_discriminator.js');
// The royalty flag day is a registry row read by literal key (W5), on the match's
// BTC-anchored snapshot block.
const gateRegistry = require('../../../consensus/gate_registry');
const CROSS_CHAIN_ROYALTY_KEY = 'cross_chain_royalty_activation.CROSS_CHAIN_ROYALTY_ACTIVATION';
const { readArchiveSeqFloorOutcome } = require('./seq/seq_floor_seed.js');
const { resolveArchiveNextSeqOverride } = require('./seq_override.js');
const { backfillSqlBatch, broadcastMatchStamps } = require('./rows/backfill.js');
const hubConfig = require('../../../config');
const { getLogger } = require('../../../observability');
const logger = getLogger();

function wholeNumber(value){
    return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

// Every leader names a reward stamp with Number() of its own BIGINT columns (round.js,
// root_round.js and canonical_forms.js rewardIds), so anything else is not a real row key.
function rewardStampShapeOk(r){
    if(!r || !wholeNumber(r.round_number)) return false;
    if(r.round_qualifier === undefined || r.round_qualifier === null) return true;
    return wholeNumber(r.round_qualifier);
}

module.exports = {

    // XMATCH canonical: byte-identical to CrossChainDexEngine.canonicalMatch /
    // the indexer's cross_settle.canonical (kept local so archive verification
    // never depends on the DEX engine being constructed).
    matchCanonical(m){
        let raw = [
            'XMATCH', m.match_id, String(m.snapshot_block),
            m.a_chain, String(m.a_action_index), m.a_tick || '', String(m.a_amount), String(m.a_ownership), m.a_payout_addr,
            m.b_chain, String(m.b_action_index), m.b_tick || '', String(m.b_amount), String(m.b_ownership), m.b_payout_addr,
            String(m.effective_time), m.network || '',
            m.a_kind || 'swap', String(m.a_filled_before != null ? m.a_filled_before : '0'),
            m.b_kind || 'swap', String(m.b_filled_before != null ? m.b_filled_before : '0')
        ].join('|');
        // Cross-chain royalty legs ride the signed match at/above the CROSS_CHAIN_ROYALTY
        // flag-day; below it the canonical is byte-identical to the legacy format.
        if(gateRegistry.activeAt(CROSS_CHAIN_ROYALTY_KEY, m.network, null, m.snapshot_block, null))
            raw += '|' + String(m.a_payout_legs || '') + '|' + String(m.b_payout_legs || '');
        // EQUIV (WI-2 bump 2): VIEW = the archived row's finalizing_view. TAG=XDEX,
        // Derive ROUND_ID from match_id and the gated reorg generations.
        if(eq.isEquivHeaderActive(m.snapshot_block, m.network))
            return eq.buildEquivCanonical(eq.ENGINE_TAGS.DEX, revive.dexRoundId(m),
                (m.finalizing_view != null ? m.finalizing_view : 0), raw);
        return raw;
    },

    // XCALL phase canonicals: byte-identical to CrossChainCallEngine.canonicalMatch
    // / the indexer's verifiers (kept local for the same reason as matchCanonical).
    callCanonical(c){
        let sha = (s) => crypto.createHash('sha256').update(String(s == null ? '' : s), 'utf8').digest('hex');
        let phase = (c.phase === 'result') ? 'result' : 'dispatch';
        let raw;
        if(c.phase === 'result'){
            raw = [
                'XCALL', 'RESULT', c.call_id, String(c.snapshot_block), c.network || '',
                c.target_chain, String(c.result_status || ''),
                sha(c.return_payload_b64), String(c.effective_time)
            ].join('|');
        } else {
            raw = [
                'XCALL', 'DISPATCH', c.call_id, String(c.snapshot_block), c.network || '',
                c.source_chain, String(c.source_action_index), String(c.source_contract_index),
                c.target_chain, String(c.target_contract_index),
                c.method, sha(c.params_json),
                String(c.gas_limit), String(c.cross_hops), String(c.effective_time)
            ].join('|');
        }
        // Derive the XCALL ROUND_ID from phase, call_id and the gated reorg generation.
        if(eq.isEquivHeaderActive(c.snapshot_block, c.network))
            return eq.buildEquivCanonical(eq.ENGINE_TAGS.XCALL, revive.callRoundId(c, phase),
                (c.finalizing_view != null ? c.finalizing_view : 0), raw);
        return raw;
    },

    // Signature quorum over a resolved validator set, byte-for-byte the same verdict
    // the indexer recovery (_quorumVerified) + quorum.js verifyHeadQuorum apply: stake-weighted
    // (source-deduped, 3*Sigma signer-source weight > 2*S) at/above STAKE_WEIGHTED_QUORUM,
    // else legacy 2f+1 count. `validatorSet` is the full [{pubkey, source, weight|amount}]
    // set (entries are objects, never bare pubkeys). It gates the wrapper's own
    // on-chain validity and every archived match/call against its cross_chain set.
    quorumVerified(canonical, sigs, validatorSet, weighted){
        // Fail CLOSED on a TRUNCATED weighted set (SWQ-TRUNC parity, mirrors
        // meetsStakeThreshold + the DEX/Call consensus refuse): an over-cap snapshot
        // under-counts summed stake S, so a stake-evicted minority could otherwise clear
        // the strict 2/3 bar and authenticate a fabricated archived match/call (or the
        // wrapper). The COUNT path proceeds (deterministic cap; see CapabilitySnapshot.getQuorum).
        if(weighted && validatorSet && validatorSet.truncated === true) return false;
        let qualified = new Set((validatorSet || []).map(v => String(v.pubkey).toLowerCase()));
        if(qualified.size === 0) return false;
        let validSigners = [], seen = new Set();
        for(let s of sigs){
            let pk = String(s.pubkey).toLowerCase();
            if(seen.has(pk) || !qualified.has(pk)) continue;
            // Mark seen only AFTER a successful verify: marking on first
            // encounter is an order-dependent quorum under-count (a garbage
            // sig ahead of the same pubkey's valid sig would drop the signer),
            // and diverges from the indexer recovery twin this must match.
            if(ValidatorIdentity.verify(canonical, String(s.sig), pk)){
                seen.add(pk);
                validSigners.push(pk);
            }
        }
        if(weighted){
            // source carries the staking source; weight (or amount, from
            // resolveCapabilitySet) carries its stake; normalize for swq.
            let weightedSet = (validatorSet || []).map(v => ({
                pubkey: String(v.pubkey).toLowerCase(),
                source: String(v.source != null ? v.source : ''),
                weight: String(v.weight != null ? v.weight : (v.amount != null ? v.amount : '0'))
            }));
            return swq.meetsStakeThreshold(weightedSet, validSigners);
        }
        let quorum = bftQuorumOrSingle(qualified.size, 1);   // majority-floored BFT quorum
        return validSigners.length >= quorum;
    },

    async backfillBatch(batchSeq, matchIds, txid, callIds, rewardIds,
                        bridgeIds, policyIds, checkpointIds, priceIds, tombstoneIds, listIds){
        // The mesh test database deliberately exposes the production query mixins but
        // applies row mutations through its in-memory update methods. A real Database
        // does not expose those fixture arrays, so reserve the fixed-query bulk path
        // for the SQL-backed implementation.
        const ids = { calls: callIds || [], rewards: rewardIds || [], bridges: bridgeIds || [],
            policies: policyIds || [], checkpoints: checkpointIds || [], prices: priceIds || [],
            tombstones: tombstoneIds || [], lists: listIds || [] };
        if(await backfillSqlBatch(this, batchSeq, matchIds, txid, ids)) return;
        // Every stamp is guarded by the archive-eligibility predicate the
        // pending selectors use (batch_seq IS NULL OR archived_status <> status):
        // a row that is already fully archived can never be re-stamped onto a
        // different batch by a replayed/forged FINALIZED, while legitimate
        // __partial__ re-archives (archived_status <> status) still stamp their
        // fresh seq. Reward rows are immutable, so batch_seq IS NULL is their
        // only pending test (mirrors the reward selector).
        for(let m of matchIds){
            await this.db.updateCrossChainMatchByMatchIdAndBatchSeq(batchSeq, m.status, txid, m.match_id);
        }
        await broadcastMatchStamps(this, matchIds, txid);
        for(let c of (callIds || [])){
            await this.db.updateCrossChainCall(batchSeq, c.status, txid, c.call_id, c.phase);
        }
        for(let r of (rewardIds || [])){
            // Rows are immutable; batch_seq is the only archive bookkeeping. Qualify the
            // stamp so a rebase-reissued archive seq cannot mark its twin archived and
            // strand it (the archive selector only picks up batch_seq IS NULL). A
            // FINALIZED from a peer predating the qualifier carries none, so fall back to
            // the unqualified stamp rather than matching nothing during a rolling deploy.
            if(!rewardStampShapeOk(r)){
                logger.warn('StateAnchorPublisher: back-fill skips reward ' + String(r && r.reward_type) +
                             '/#' + String(r && r.round_number) + ' whose round or qualifier is not a whole number');
                continue;
            }
            let qualified = (r.round_qualifier !== undefined && r.round_qualifier !== null);
            let rewardType  = String(r.reward_type);
            let roundNumber = r.round_number;
            let pubkey      = String(r.validator_pubkey).toLowerCase();
            if(qualified)
                await this.db.updateValidatorRewardArchiveBatchSeqByQualifier(batchSeq, rewardType, roundNumber, pubkey, r.round_qualifier);
            else
                await this.db.updateValidatorRewardArchiveBatchSeq(batchSeq, rewardType, roundNumber, pubkey);
        }
        await this.backfillBridgePolicyRows(batchSeq, txid, bridgeIds, policyIds);
        await this.backfillCheckpointPriceRows(batchSeq, checkpointIds, priceIds, tombstoneIds);
        await this.backfillListRows(batchSeq, txid, listIds);
    },

    // The regtest-only pinned seq (seq_override.js), or null. Throws a named error when the
    // override is set off regtest, so a misconfigured hub cannot draw from it.
    archiveNextSeqOverride(){
        return resolveArchiveNextSeqOverride(this.network || hubConfig.HUB_NETWORK);
    },

    // `leaderMin` is passed only by the v1 leader draw (leaderBatchSeqAboveOwn); the
    // follower refusal and the fold co-sign equality call this with no argument.
    async getNextBatchSeq(leaderMin){
        // A pinned regtest seq wins over the rows and every floor below, by design.
        let pinned = this.archiveNextSeqOverride();
        if(pinned !== null) return pinned;
        // Spans every batch_seq-bearing table (listed in db.getNextAnchorBatchSeq) so a
        // fresh seq is unique across all of them (consensus-uniform: all hubs compute the
        // same next seq from quorum-agreed rows).
        let r = await this.db.getNextAnchorBatchSeq();
        let local = (r && r.length > 0) ? Number(r[0].next_seq) : 0;
        // Start the leader's draw at its own floor, and measure the peer cap below from there
        if(Number.isSafeInteger(leaderMin) && leaderMin > local) local = leaderMin;
        // Evaluate sources independently so one implausible claim cannot mask a
        // lower honest floor. Fall back to the scalar for old hand-built fixtures.
        let sources = this._consumedSeqBySource instanceof Map && this._consumedSeqBySource.size > 0
            ? this._consumedSeqBySource : new Map([['legacy', this._observedConsumedBatchSeq]]);
        if(!(this._consumedSeqImplausibleWarned instanceof Map)) this._consumedSeqImplausibleWarned = new Map();
        let consumed = -1;
        for(let [source, seq] of sources){
            let floor = Number(seq) + 1;
            if(!(floor > local)) continue;
            if(!Number.isSafeInteger(floor) || floor - local > this._archiveSeqFloorMaxJump){
                if(this._consumedSeqImplausibleWarned.get(source) !== seq){
                    this._consumedSeqImplausibleWarned.set(source, seq);
                    logger.warn('StateAnchorPublisher: consumed batch seq ' + seq + ' from ' + source +
                                 ' is more than ' + this._archiveSeqFloorMaxJump + ' above our own next seq ' +
                                 local + '; ignoring that source as implausible');
                }
                continue;
            }
            if(Number(seq) > consumed) consumed = Number(seq);
        }
        if(consumed < 0) return local;
        let floor = consumed + 1;
        logger.warn('StateAnchorPublisher: own rows give next batch seq ' + local + ' but the federation has ' +
                     'already consumed ' + consumed + '; drawing ' + floor +
                     ' (this hub is behind on an archive back-fill)');
        return floor;
    },

    // Highest batch seq this hub's own DOGE address is known to have spent, or -1.
    ownArchiveSeqFloor(){
        return Number.isSafeInteger(this._ownArchiveBatchSeq) ? this._ownArchiveBatchSeq : -1;
    },

    // Record a batch seq our own DOGE address spent: a head this process just sent, or the
    // highest archive head the DOGE indexer holds for our address. Never fed from a peer.
    noteOwnArchiveSeq(seq){
        // Accept only a whole number >= 0 given as a number or numeric string
        if(typeof seq !== 'number' && typeof seq !== 'string') return;
        if(seq === '') return;
        let s = Number(seq);
        if(!Number.isSafeInteger(s) || s < 0) return;
        if(s > this.ownArchiveSeqFloor()) this._ownArchiveBatchSeq = s;
    },

    async refreshDurableArchiveSeqFloor(){
        const rows = await this.db.getAnchorPublishedArchiveMaxSeq(String(this.network));
        // MAX over an empty table is one row holding NULL, and Number(null) is 0
        const max = rows && rows.length > 0 ? rows[0].max_seq : null;
        if(max === null || max === undefined) return;
        this.noteOwnArchiveSeq(Number(max));
    },

    // Require a definitive author-history read after a send may have landed without
    // recording its seq. The refresh cannot detect a head that remains unmined.
    markOwnArchiveSeqFloorUnknown(seq, reason){
        this._ownArchiveSeqFloorKnown = false;
        logger.warn('StateAnchorPublisher: archive batch ' + seq + ' may have reached DOGE but its own-address ' +
                    'seq floor was not recorded (' + reason + '); requiring an indexer refresh before another draw');
    },

    // Re-read our address's highest archive seq from the DOGE indexer before a leader draw.
    // A failed read keeps a known floor, but leaves a fresh process unknown and unable to draw.
    // True when the floor rose.
    async refreshOwnArchiveSeqFloor(){
        await this.refreshDurableArchiveSeqFloor();
        let ix = this.indexers && this.indexers.DOGE;
        let outcome = await readArchiveSeqFloorOutcome({
            indexerCall: (coin, method, params) => this.indexerCall(coin, method, params),
            dogeAddress: this.dogeAddress, dogeIndexerUrl: ix && ix.url, logger
        });
        let before = this.ownArchiveSeqFloor();
        if(outcome.kind === 'ok' || outcome.kind === 'none')
            this._ownArchiveSeqFloorKnown = true;
        if(outcome.kind === 'ok') this.noteOwnArchiveSeq(outcome.seq);
        return this.ownArchiveSeqFloor() > before;
    },

    // A configured publisher must learn a definitive own-address floor before it
    // draws. An explicit regtest seq override keeps its drill-only bypass.
    ownArchiveSeqFloorUnknown(){
        if(this.archiveNextSeqOverride() !== null) return false;
        let ix = this.indexers && this.indexers.DOGE;
        return Boolean(this.dogeAddress && ix && ix.url && !this._ownArchiveSeqFloorKnown);
    },

    // Return the v1 leader's seq: `drawn`, or a redraw above every seq our own address spent
    // (own author history, so no jump cap). Followers never read this floor: chunk sets bind
    // per (seq, author), so co-signing another author's head under our spent seq reuses nothing.
    async leaderBatchSeqAboveOwn(drawn){
        // The pinned seq exists to reuse a seq this address spent; the redraw would undo it.
        if(this.archiveNextSeqOverride() !== null) return drawn;
        await this.refreshOwnArchiveSeqFloor();
        let ownSpent = this.ownArchiveSeqFloor();
        if(ownSpent < 0 || drawn > ownSpent) return drawn;
        logger.warn('StateAnchorPublisher: next batch seq ' + drawn + ' but this hub\'s own DOGE address ' +
                     'already spent batch seq ' + ownSpent + '; leading at least ' + (ownSpent + 1));
        return Math.max(Number(await this.getNextBatchSeq(ownSpent + 1)), ownSpent + 1);
    },

    // True when our own DOGE address already spent the fold leader's drawn seq. The fold
    // co-sign equality rules out the v1 redraw, so the leader leaves that archive to a member
    // with another address (the indexer refuses only a repeated seq from one author).
    foldSeqSpentByOwnAddress(drawn){
        if(this.archiveNextSeqOverride() !== null) return false;
        let ownSpent = this.ownArchiveSeqFloor();
        if(ownSpent < 0 || Number(drawn) > ownSpent) return false;
        logger.warn('StateAnchorPublisher: fold archive seq ' + drawn + ' but this hub\'s own DOGE address ' +
                     'already spent batch seq ' + ownSpent + '; publishing the bundle without an archive ' +
                     'until another member archives these rows');
        return true;
    },

    // Maps a state_checkpoints row to the 9 identity fields only; deliberately OMITS
    // state_root / state_root_version / block_merkle_root / block_merkle_version.
    // The co-sign guards that consume this compare via rawCanonicalCheckpoint, so the
    // omission is safe; adding the root fields to only one operand of a guard would flip
    // it fail-closed post-flag-day. Never carry roots here one-sided.
    cpFromRow(row){
        return {
            chain: String(row.chain), network: String(row.network), block_index: Number(row.block_index),
            block_hash: String(row.block_hash), ledger_hash: String(row.ledger_hash),
            actions_hash: String(row.actions_hash), contract_hash: String(row.contract_hash),
            checkpoint_seq: Number(row.checkpoint_seq), snapshot_block: Number(row.snapshot_block)
        };
    },

    parseSigs(raw){
        try {
            let sigs = JSON.parse(String(raw || '[]'));
            return Array.isArray(sigs) ? sigs.filter(s => s && s.pubkey && s.sig) : [];
        } catch(e){ return []; }
    },

    // crc32 over the UNCOMPRESSED archive JSON (zlib version independent).
    crc32Hex(str){
        let n = zlib.crc32 ? zlib.crc32(Buffer.from(str, 'utf8')) : this.crc32Fallback(Buffer.from(str, 'utf8'));
        return (n >>> 0).toString(16).padStart(8, '0');
    },

    crc32Fallback(buf){
        let c, crc = 0xFFFFFFFF;
        for(let i = 0; i < buf.length; i++){
            c = (crc ^ buf[i]) & 0xFF;
            for(let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
            crc = (crc >>> 8) ^ c;
        }
        return (crc ^ 0xFFFFFFFF) >>> 0;
    }

};
