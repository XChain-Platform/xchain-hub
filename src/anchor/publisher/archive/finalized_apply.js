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
 * ANCHOR publisher - applying FINALIZED
 *
 * Stamping an announced archive into our own rows, and the deferral queue that
 * holds an announcement until its head is buried.
 *
 ********************************************************************/

'use strict';

const crypto = require('crypto');
const ar = require('../../../consensus/gates/anchor_reward_gate.js');
const { serialPass } = require('../drain_serial.js');
const { samePriceKey } = require('./unheld_row.js');
const { v1ArchiveContentBindingActive } = require('./content_binding/content_binding_gate.js');
const { getLogger } = require('../../../observability');
const logger = getLogger();

function finalizedBackfillArgs(d, calls, rewards, q, prices){
    const args = [Number(d.batch_seq), d.matches, d.txid ? String(d.txid) : null,
                  calls, rewards, q.bridges, q.policies, q.checkpoints, prices, q.tombstones,
                  q.lists || []];
    return args;
}

async function localArchiveCheckpoint(publisher, d){
    let cpId = publisher.observedArchiveCheckpoint(Number(d.batch_seq));
    let hasCheckpointStore = publisher.db &&
        typeof publisher.db.getStateCheckpointByChain === 'function';
    let cpRows = cpId && cpId.snapshot_block == null && hasCheckpointStore
        ? await publisher.db.getStateCheckpointByChain(
            cpId.chain, cpId.network, Number(cpId.block_index), Number(cpId.checkpoint_seq))
        : [];
    let cp = cpId && cpId.snapshot_block != null ? cpId : cpRows && cpRows[0];
    let snapshotBlock = cp && cp.snapshot_block != null ? Number(cp.snapshot_block) : NaN;
    if(!cp || !Number.isFinite(snapshotBlock)){
        logger.warn('StateAnchorPublisher: FINALIZED (batch ' + d.batch_seq + ') local checkpoint row missing; ' +
                    'NOT mirroring the archive reward');
        return null;
    }
    if(snapshotBlock !== Number(d.snapshot_block)){
        logger.warn('StateAnchorPublisher: FINALIZED (batch ' + d.batch_seq + ') announced snapshot_block ' +
                    d.snapshot_block + ' differs from local checkpoint block ' + snapshotBlock +
                    '; NOT mirroring the archive reward');
        return null;
    }
    return { network: String(cpId.network), snapshotBlock: snapshotBlock };
}

async function mirrorArchiveReward(publisher, d, sender){
    const cp = await localArchiveCheckpoint(publisher, d);
    if(!cp) return;
    let setAtSnap = await publisher.archiveFollowerPubkeys(
        cp.snapshotBlock, cp.network, 'archive_publish');
    if(!setAtSnap.includes(sender)){
        logger.warn('StateAnchorPublisher: FINALIZED (batch ' + d.batch_seq + ') sender not in the ' +
                    'archive publisher set at local snapshot_block ' + cp.snapshotBlock +
                    '; NOT mirroring the archive reward');
        return;
    }
    // Below the flag day, the mirror requires the checkpoint's on-chain verification.
    // At or above it, the derived reward retires this mirror.
    let archiveVerified = 'flag-day-derived (mirror retired)';
    if(!ar.isArchiveRewardActive(cp.snapshotBlock, cp.network)){
        archiveVerified = v1ArchiveContentBindingActive(cp.snapshotBlock, cp.network)
            ? await publisher.verifyFinalizedArchiveOnChain(d, sender)
            : await publisher.verifyArchiveCheckpointOnChain(Number(d.batch_seq), String(d.txid));
    }
    if(archiveVerified === 'verified')
        publisher.recordReward('anchor_archive', Number(d.batch_seq), sender, cp.snapshotBlock, cp.network);
    else
        logger.warn('StateAnchorPublisher: FINALIZED (batch ' + d.batch_seq + ') archive checkpoint ' +
                    'not on-chain verified (' + archiveVerified + '); NOT mirroring the archive reward');
}

module.exports = {

    // Apply a FINALIZED whose archive head is confirmed on DOGE at depth: stamp the
    // announced statuses + txid, then mirror the leader's reward. Shared by the
    // immediate-receipt path and the deferred drain, so an announcement that arrives at
    // 0 confirmations lands EXACTLY the same rows as one that arrives already buried.
    async applyFinalized(d, sender, calls, rewards, quorumRows){
        const q = quorumRows || this.finalizedQuorumRows(d);
        const prices = await this.finalizedPricesWithLocalProof(q.prices);
        await this.backfillBatch(...finalizedBackfillArgs(d, calls, rewards, q, prices));
        if(typeof this.settleObservedRootArchive === 'function')
            await this.settleObservedRootArchive(d, sender).catch(error =>
                logger.warn('StateAnchorPublisher: root body settle failed: ' + (error && error.message)));
        // Mirror the leader's archive-publish reward (sender is signature-verified),
        // on the BUNDLE_DONE rail. Only a COMPLETE publish earns it (the leader
        // skips its own reward on lost chunks and marks rows __partial__).
        let partial = (d.matches || []).some(m => m && m.status === '__partial__') ||
                      calls.some(c => c && c.status === '__partial__');
        if(d.txid && !partial && Number.isFinite(Number(d.snapshot_block)))
            await mirrorArchiveReward(this, d, sender);
    },

    async finalizedPricesWithLocalProof(prices){
        const heldRounds = new Map();
        const localPrices = [];
        for(const price of (prices || [])){
            const round = Number(price.round_number);
            if(!heldRounds.has(round))
                heldRounds.set(round, await this.db.findPriceSnapshotsForRound(round));
            const held = (heldRounds.get(round) || []).find(row => samePriceKey(row, price));
            if(!held || String(held.status) === 'skipped') continue;
            if(price.status === '__partial__'){
                localPrices.push(price);
                continue;
            }
            const proofSha = crypto.createHash('sha256')
                .update(String(held.consensus_proof)).digest('hex');
            localPrices.push(Object.assign({}, price, {
                proof_sha: proofSha,
                reference_block: Number(held.reference_block),
                source_action_index: held.source_action_index == null ? null : Number(held.source_action_index)
            }));
        }
        return localPrices;
    },

    // Queue an authenticated FINALIZED whose archive head is not yet buried. Keyed on
    // the announcement's full identity INCLUDING the txid, so two competing txids for
    // one batch are tracked separately and whichever actually confirms wins. Queuing
    // grants no authority: the entry is re-verified in full before it can stamp.
    deferFinalized(d, sender, calls, rewards, quorumRows, reason){
        if(reason === undefined){
            reason = quorumRows;
            quorumRows = this.finalizedQuorumRows(d);
        }
        let key = [Number(d.batch_seq), String(d.txid), String(sender)].join('|');
        if(this._deferredFinalized.has(key)) return;
        // Bounded: drop the OLDEST entry rather than the new one (Map preserves
        // insertion order), so a flood cannot pin the queue on stale announcements.
        if(this._deferredFinalized.size >= this.announceQueueMax){
            let oldest = this._deferredFinalized.keys().next().value;
            this._deferredFinalized.delete(oldest);
            logger.warn('StateAnchorPublisher: deferred FINALIZED queue full (' + this.announceQueueMax +
                         '); dropped the oldest entry ' + oldest);
        }
        this._deferredFinalized.set(key, {
            d: d, sender: sender, calls: calls, rewards: rewards,
            quorumRows: quorumRows, at: Date.now()
        });
        logger.info('StateAnchorPublisher: FINALIZED (batch ' + d.batch_seq + ') archive head not yet buried (' +
                    reason + '); seq staged under the __partial__ sentinel, queued for re-verification (' +
                    this._deferredFinalized.size + ' pending)');
    },

    // Re-verify queued FINALIZED announcements and stamp the ones whose archive head has
    // since been buried. Runs on the announceRetryMs timer and at the head of every
    // flush, alongside the BUNDLE_DONE drain. Authenticity (membership, signature over the
    // txid-bearing canonical, observed-leader) was settled at receipt and cannot change;
    // what is re-checked is the head's on-chain depth, plus the announced CONTENT, which
    // can move (a row may have advanced status while the entry sat in the queue). Passes
    // never overlap, for the reason given at drainDeferredBundleDone.
    drainDeferredFinalized(){
        return serialPass(this, '_finalizedDrain', () => this.runFinalizedDrain());
    },

    // One pass of the drain above, over a copy of the queue taken when the pass starts.
    async runFinalizedDrain(){
        if(this._deferredFinalized.size === 0) return;
        for(let [key, entry] of [...this._deferredFinalized]){
            let d = entry.d;
            if(Date.now() - entry.at > this.announceRetryTtlMs){
                this._deferredFinalized.delete(key);
                logger.warn('StateAnchorPublisher: deferred FINALIZED ' + key + ' expired after ' +
                             this.announceRetryTtlMs + 'ms without confirming; dropping (the staged rows are ' +
                             'still archive-eligible and re-archive under a fresh seq)');
                continue;
            }
            try {
                let v = await this.verifyFinalizedArchiveBackfill(d, entry.sender);
                if(v === 'verified'){
                    // A content mismatch is a decided rejection and drops the entry; a
                    // thrown read or write keeps it for the next pass. A retry is safe:
                    // backfillBatch stamps only rows still archive-eligible, and the TTL
                    // above still bounds the entry.
                    try {
                        if(!(await this.verifyFinalizedAgainstLocal(
                            d.matches, entry.calls, entry.rewards, entry.quorumRows))){
                            this._deferredFinalized.delete(key);
                            logger.warn('StateAnchorPublisher: deferred FINALIZED ' + key + ' confirmed on DOGE but its ' +
                                         'announced content no longer matches our DB; dropping the back-fill');
                            continue;
                        }
                        await this.applyFinalized(d, entry.sender, entry.calls, entry.rewards, entry.quorumRows);
                    } catch(werr){
                        logger.warn('StateAnchorPublisher: deferred FINALIZED ' + key + ' confirmed on DOGE but ' +
                                     'its back-fill FAILED (' + (werr && werr.message) + '); entry retained for a later drain');
                        continue;
                    }
                    this._deferredFinalized.delete(key);
                    logger.info('StateAnchorPublisher: deferred FINALIZED ' + key + ' confirmed on DOGE; stamped');
                } else if(String(v).startsWith('rejected')){
                    this._deferredFinalized.delete(key);
                    logger.warn('StateAnchorPublisher: deferred FINALIZED ' + key + ' REJECTED on re-verification (' +
                                 v + '); dropped');
                }
            } catch(e){
                logger.warn('StateAnchorPublisher: deferred FINALIZED ' + key + ' re-verification error: ' + (e && e.message));
            }
        }
    },

    // FINALIZED content re-verification (receiver side; the XANCFIN canonical
    // does not commit to the announced id/status lists). For every announced
    // row this hub holds locally, the announced status must be the '__partial__'
    // sentinel (keeps the row archive-eligible; benign) or byte-equal our row's
    // current status. A row we do NOT hold passes: its UPDATE is a no-op and a
    // late joiner has no copy of earlier history. Announced rewards must at
    // least be anchor-rail rows (same bar verifyArchiveAgainstLocal sets);
    // their UPDATE only ever stamps batch_seq on rows we already derived.
    async verifyFinalizedAgainstLocal(matches, calls, rewards, quorumRows){
        for(let m of (matches || [])){
            if(!m || m.match_id == null) return false;
            if(m.status === '__partial__') continue;
            let rows = await this.db.getCrossChainMatchByMatchId(m.match_id);
            if(rows && rows.length > 0 && String(rows[0].status) !== String(m.status)){
                logger.warn('StateAnchorPublisher: FINALIZED match ' + String(m.match_id).substring(0, 16) +
                             "... announces status '" + m.status + "' but our row holds '" + rows[0].status + "'");
                return false;
            }
        }
        for(let c of (calls || [])){
            if(!c || c.call_id == null) return false;
            if(c.status === '__partial__') continue;
            let rows = await this.db.getCrossChainCallByCallIdAndPhase(c.call_id, c.phase);
            if(rows && rows.length > 0 && String(rows[0].status) !== String(c.status)){
                logger.warn('StateAnchorPublisher: FINALIZED call ' + String(c.call_id).substring(0, 16) +
                             "... (" + c.phase + ") announces status '" + c.status + "' but our row holds '" + rows[0].status + "'");
                return false;
            }
        }
        for(let r of (rewards || [])){
            if(!r || !/^anchor_[A-Za-z_]+$/.test(String(r.reward_type || ''))){
                logger.warn('StateAnchorPublisher: FINALIZED reward list carries a non-anchor reward_type; rejecting');
                return false;
            }
        }
        const q = quorumRows || {
            bridges: [], policies: [], checkpoints: [], prices: [], tombstones: [], lists: []
        };
        for(const b of q.bridges){
            if(!b || b.transfer_id == null || b.status == null) return false;
            if(b.status === '__partial__') continue;
            const rows = await this.db.getBridgeTransferByTransferId(b.transfer_id);
            if(rows && rows.length > 0 && String(rows[0].status) !== String(b.status)) return false;
        }
        for(const p of q.policies) if(!p || p.snapshot_id == null) return false;
        for(const l of (q.lists || [])) if(!l || l.snapshot_id == null) return false;
        for(const c of q.checkpoints)
            if(!c || c.chain == null || c.network == null || c.checkpoint_seq == null) return false;
        for(const p of q.prices){
            if(!p || p.round_number == null || p.coin_pair == null || p.status == null ||
               p.batch_block_time == null || p.proof_sha == null) return false;
            if(p.status === '__partial__') continue;
            const rows = await this.db.findPriceSnapshotsForRound(Number(p.round_number));
            const held = (rows || []).find(r => samePriceKey(r, p));
            const ignoredSkip = held && String(held.status) === 'skipped' &&
                String(p.status) !== 'skipped';
            if(held && !ignoredSkip && (String(held.status) !== String(p.status) ||
                        Number(held.batch_block_time) !== Number(p.batch_block_time))) return false;
        }
        for(const t of q.tombstones)
            if(!t || t.round_number == null || t.coin_pair == null) return false;
        return true;
    },

    finalizedCanonical(batchSeq, txid, count){
        return 'XANCFIN|' + String(batchSeq) + '|' + String(txid || '') + '|' + String(count);
    },

    // A root-only FINALIZED has a distinct signature domain. A v1.0.10 follower
    // checks the legacy canonical, rejects this frame, and leaves its signed body
    // untouched until it upgrades. New followers bind settlement to the exact root
    // commitment and still accept legacy full-list FINALIZED frames.
    finalizedRootCanonical(batchSeq, txid, rowRoot, rowCount, matchCount, checkpoint){
        const cp = checkpoint || {};
        return ['XANCFINROOT', String(batchSeq), String(txid || ''),
            String(rowRoot || '').toLowerCase(), String(rowCount), String(matchCount),
            String(cp.chain || ''), String(cp.network || ''), String(cp.block_index),
            String(cp.checkpoint_seq), String(cp.snapshot_block)].join('|');
    }

};
