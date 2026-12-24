/*********************************************************************
 *
 * Copyright © 2025-2026 Dankest, LLC
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * XChain Hub - signed row-root reconciliation
 *
 ********************************************************************/

'use strict';

const SIGNED_RECONCILE_LIMIT = 4;
const CHECKPOINT_RECOVERY_LIMIT = 256;
const SIGNED_RETRY_MAX_MS = 60 * 60 * 1000;
const LOOKUP_ERROR = Symbol('lookup-error');

function signedRootKey(batch){
    return String(batch.network) + '|' + String(batch.row_root).toLowerCase();
}

function retryMap(ctx){
    if(!(ctx._signedRootRetry instanceof Map)) ctx._signedRootRetry = new Map();
    return ctx._signedRootRetry;
}

function backoffSignedRoot(ctx, batch){
    const retries = retryMap(ctx);
    const key = signedRootKey(batch);
    const prior = retries.get(key) || { attempts: 0 };
    const attempts = prior.attempts + 1;
    const base = Math.max(1000, Number(ctx.announceRetryMs) || 300000);
    retries.delete(key);
    retries.set(key, { attempts, nextAt: Date.now() + Math.min(
        SIGNED_RETRY_MAX_MS, base * Math.pow(2, Math.min(attempts - 1, 8))) });
    while(retries.size > 1024) retries.delete(retries.keys().next().value);
}

function signedRootDue(ctx, batch){
    const state = retryMap(ctx).get(signedRootKey(batch));
    return !state || Date.now() >= state.nextAt;
}

function storedCheckpoint(batch){
    const chain = String(batch && batch.chain || '');
    const blockIndex = Number(batch && batch.block_index);
    const checkpointSeq = Number(batch && batch.checkpoint_seq);
    if(!chain || !Number.isSafeInteger(blockIndex) || blockIndex < 0 ||
       !Number.isSafeInteger(checkpointSeq) || checkpointSeq < 0) return null;
    return { chain, network: String(batch.network), block_index: blockIndex,
        checkpoint_seq: checkpointSeq };
}

function lookupAuthor(ctx, batch){
    if(!ctx.identity || typeof ctx.identity.getPubkeyHex !== 'function' || !ctx.dogeAddress)
        return null;
    return String(ctx.identity.getPubkeyHex()).toLowerCase() === String(batch.author).toLowerCase()
        ? String(ctx.dogeAddress) : null;
}

async function lookupSignedRoot(ctx, batch, cp){
    const indexer = ctx.indexers && ctx.indexers.DOGE;
    if(!indexer || !indexer.url) return null;
    const expectedAuthor = lookupAuthor(ctx, batch);
    const params = {
        chain: cp.chain, network: cp.network, block_index: cp.block_index,
        checkpoint_seq: cp.checkpoint_seq,
        row_root: String(batch.row_root).toLowerCase(), row_count: Number(batch.row_count),
        match_count: Number(batch.match_count)
    };
    if(expectedAuthor) params.author = expectedAuthor;
    let row;
    try {
        row = await ctx.indexerCall('DOGE', 'getarchiveanchorbyroot', params);
    } catch(_error){ return LOOKUP_ERROR; }
    if(!row || !row.exists || /^invalid/i.test(String(row.status || ''))) return null;
    if(String(row.row_root || '').toLowerCase() !== String(batch.row_root).toLowerCase() ||
       Number(row.row_count) !== Number(batch.row_count) ||
       Number(row.match_count) !== Number(batch.match_count)) return null;
    if(Number(row.match_batch_seq) !== Number(batch.batch_seq)) return null;
    // The durable author is a validator signing pubkey. The indexer author is a DOGE
    // address, so compare it only when this is our own batch and our address is known.
    if(expectedAuthor && String(row.author || '') !== expectedAuthor) return null;
    return row;
}

async function recoverSignedCheckpoint(ctx, batch){
    const stored = storedCheckpoint(batch);
    if(stored){
        const row = await lookupSignedRoot(ctx, batch, stored);
        return row === LOOKUP_ERROR ? null : { cp: stored, row };
    }
    if(!ctx.db || typeof ctx.db.findAnchorRootCheckpointCandidates !== 'function') return null;
    if(!(ctx._signedRootCheckpointOffsets instanceof Map))
        ctx._signedRootCheckpointOffsets = new Map();
    const key = signedRootKey(batch);
    const offset = ctx._signedRootCheckpointOffsets.get(key) || 0;
    const candidates = await ctx.db.findAnchorRootCheckpointCandidates(
        String(batch.network), batch.created_at || null, offset);
    const candidate = candidates && candidates[0];
    if(!candidate){ ctx._signedRootCheckpointOffsets.delete(key); return null; }
    const cp = {
        chain: String(candidate.chain), network: String(candidate.network),
        block_index: Number(candidate.block_index), checkpoint_seq: Number(candidate.checkpoint_seq)
    };
    const row = await lookupSignedRoot(ctx, batch, cp);
    if(row === LOOKUP_ERROR) return null;
    ctx._signedRootCheckpointOffsets.set(key, (offset + 1) % CHECKPOINT_RECOVERY_LIMIT);
    if(!row) return null;
    ctx._signedRootCheckpointOffsets.delete(key);
    if(typeof ctx.db.updateAnchorRootBatchCheckpointIdentity === 'function')
        await ctx.db.updateAnchorRootBatchCheckpointIdentity(
            String(batch.network), String(batch.row_root).toLowerCase(), cp);
    Object.assign(batch, { chain: cp.chain, block_index: cp.block_index,
        checkpoint_seq: cp.checkpoint_seq });
    return { cp, row };
}

async function buriedSignedRoot(ctx, batch){
    const found = await recoverSignedCheckpoint(ctx, batch);
    const row = found && found.row;
    if(!row) return null;
    if(!(Number(row.confirmations) >= ctx.dogeConfirmations)) return null;
    const txid = String(row.txid || '').toLowerCase();
    if(!/^[0-9a-f]{64}$/.test(txid)) return null;
    const dogeBlock = Number(row.block_index_doge);
    return { txid, dogeBlock: Number.isSafeInteger(dogeBlock) && dogeBlock > 0 ? dogeBlock : null };
}

async function settleSignedBatch(ctx, batch){
    const anchor = await buriedSignedRoot(ctx, batch);
    if(!anchor) return false;
    let held = typeof batch.body_json === 'string' ? batch : null;
    if(!held){
        if(!ctx.db || typeof ctx.db.getAnchorRootBatch !== 'function') return false;
        const rows = await ctx.db.getAnchorRootBatch(String(batch.network), String(batch.row_root));
        held = rows && rows[0];
    }
    if(!held || String(held.status) !== 'signed' || typeof held.body_json !== 'string' ||
       Number(held.batch_seq) !== Number(batch.batch_seq) ||
       String(held.author).toLowerCase() !== String(batch.author).toLowerCase()) return false;
    await ctx.settleRootArchiveBody({
        network: String(batch.network), rowRoot: String(batch.row_root).toLowerCase(),
        author: String(batch.author).toLowerCase(), batchSeq: Number(batch.batch_seq),
        rowCount: Number(batch.row_count), matchCount: Number(batch.match_count),
        anchorTxid: anchor.txid, dogeBlock: anchor.dogeBlock,
        chain: batch.chain, blockIndex: batch.block_index,
        checkpointSeq: batch.checkpoint_seq
    }, held.body_json);
    if(typeof ctx.noteConsumedBatchSeq === 'function')
        ctx.noteConsumedBatchSeq(Number(batch.batch_seq), 'buried signed root reconciliation',
            'root:' + String(batch.author).toLowerCase());
    return true;
}

module.exports = {
    async runSignedRootReconciliation(limit = SIGNED_RECONCILE_LIMIT){
        if(!this.db || typeof this.db.findSignedAnchorRootBatches !== 'function') return 0;
        const afterId = Number.isSafeInteger(this._signedRootScanAfterId) ? this._signedRootScanAfterId : 0;
        const batches = await this.db.findSignedAnchorRootBatches(this.network, limit, afterId);
        if(batches && batches.length){
            const lastId = Number(batches[batches.length - 1].id);
            this._signedRootScanAfterId = Number.isSafeInteger(lastId) ? lastId : 0;
        }
        if(!batches || batches.length < limit) this._signedRootScanAfterId = 0;
        let settled = 0;
        for(const batch of (batches || [])){
            if(!signedRootDue(this, batch)) continue;
            if(await settleSignedBatch(this, batch)){
                retryMap(this).delete(signedRootKey(batch));
                settled++;
            } else backoffSignedRoot(this, batch);
        }
        return settled;
    },

    settleSignedRootArchives(limit = SIGNED_RECONCILE_LIMIT){
        if(this._signedRootSettlePass) return this._signedRootSettlePass;
        this._signedRootSettlePass = (async () => {
            const settled = await this.runSignedRootReconciliation(limit);
            const discovered = await this.runRootArchiveDiscovery();
            return settled + discovered;
        })()
            .finally(() => { this._signedRootSettlePass = null; });
        return this._signedRootSettlePass;
    },

    async reconcileRootBatchSeq(network, batchSeq){
        if(!this.db || typeof this.db.findAnchorRootBatchesBySeq !== 'function') return false;
        const batches = await this.db.findAnchorRootBatchesBySeq(String(network), Number(batchSeq));
        for(const batch of (batches || []))
            if(String(batch.status) === 'anchored') return true;
        for(const batch of (batches || [])){
            if(String(batch.status) !== 'signed') continue;
            if(await settleSignedBatch(this, batch)) return true;
        }
        return false;
    }
};
