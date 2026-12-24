/*********************************************************************
 *
 * Copyright © 2025-2026 Dankest, LLC
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * XChain Hub - buried row-root discovery
 *
 ********************************************************************/

'use strict';

const ROOT = /^[0-9a-f]{64}$/;
const ROOT_DISCOVERY_CALL_LIMIT = 4;
const ROOT_DISCOVERY_PAGE_LIMIT = 32;
const ROOT_DISCOVERY_CHECKPOINT_PAGE = 32;
const ROOT_DISCOVERY_STATE_LIMIT = 4096;
const ROOT_DISCOVERY_RETRY_MAX_MS = 60 * 60 * 1000;

function validTxid(value){
    const txid = String(value || '').toLowerCase();
    return /^[0-9a-f]{64}$/.test(txid) ? txid : null;
}

function validDiscoveryCheckpoint(row){
    if(!row || !row.chain || !row.network) return null;
    const blockIndex = Number(row.block_index);
    const checkpointSeq = Number(row.checkpoint_seq);
    if(!Number.isSafeInteger(blockIndex) || blockIndex < 0 ||
       !Number.isSafeInteger(checkpointSeq) || checkpointSeq < 0) return null;
    return { chain: String(row.chain), network: String(row.network),
        block_index: blockIndex, checkpoint_seq: checkpointSeq,
        snapshot_block: Number(row.snapshot_block) };
}

function discoveryRoot(anchors, txid, confirmations){
    const rows = (anchors || []).filter(row => row && Number(row.version) === 3 &&
        !/^invalid/i.test(String(row.status || '')) &&
        Number(row.confirmations) >= confirmations);
    for(const tail of rows){
        if(tail.match_batch_seq === null || tail.match_batch_seq === undefined ||
           tail.match_batch_seq === '') continue;
        const batchSeq = Number(tail.match_batch_seq);
        const rowRoot = String(tail.row_root || '').toLowerCase();
        const rowCount = Number(tail.row_count);
        const matchCount = Number(tail.match_count);
        if(!Number.isSafeInteger(batchSeq) || batchSeq < 0 || !ROOT.test(rowRoot) ||
           !Number.isSafeInteger(rowCount) || rowCount < 1 ||
           !Number.isSafeInteger(matchCount) || matchCount < 0 || matchCount > rowCount) continue;
        const head = rows.find(row => Number(row.action_index) === Number(tail.action_index) &&
            String(row.row_root || '').toLowerCase() === rowRoot && row.checkpoint_chain &&
            Number(row.row_count) === rowCount && Number(row.match_count) === matchCount);
        if(!head) continue;
        const cp = {
            chain: String(head.checkpoint_chain), network: String(head.checkpoint_network),
            block_index: Number(head.block_index), checkpoint_seq: Number(head.checkpoint_seq),
            snapshot_block: Number(head.snapshot_block)
        };
        if(!validDiscoveryCheckpoint(cp) || cp.network !== String(tail.checkpoint_network || cp.network))
            continue;
        const author = String(tail.publisher || head.publisher || '').toLowerCase();
        if(!/^[0-9a-f]{64}$/.test(author) ||
           String(head.publisher || '').toLowerCase() !== author) continue;
        const dogeBlock = Number(tail.block_index_doge);
        return { txid, cp, author, batchSeq, rowRoot, rowCount, matchCount,
            dogeBlock: Number.isSafeInteger(dogeBlock) && dogeBlock > 0 ? dogeBlock : null };
    }
    return null;
}

function discoveredRootKey(root){
    return String(root.batchSeq) + '|' + String(root.author) + '|' + String(root.rowRoot);
}

function discoveryWork(ctx){
    if(!(ctx._rootDiscoveryWork instanceof Map)) ctx._rootDiscoveryWork = new Map();
    return ctx._rootDiscoveryWork;
}

function discoverySettled(ctx){
    if(!(ctx._rootDiscoverySettled instanceof Set)) ctx._rootDiscoverySettled = new Set();
    return ctx._rootDiscoverySettled;
}

function discoveryRetryMap(ctx){
    if(!(ctx._rootDiscoveryRetry instanceof Map)) ctx._rootDiscoveryRetry = new Map();
    return ctx._rootDiscoveryRetry;
}

function discoveredRootDue(ctx, key){
    const state = discoveryRetryMap(ctx).get(key);
    return !state || Date.now() >= state.nextAt;
}

function backoffDiscoveredRoot(ctx, key){
    const retries = discoveryRetryMap(ctx);
    const prior = retries.get(key) || { attempts: 0 };
    const attempts = prior.attempts + 1;
    const base = Math.max(1000, Number(ctx.announceRetryMs) || 300000);
    retries.delete(key);
    retries.set(key, { attempts, nextAt: Date.now() + Math.min(
        ROOT_DISCOVERY_RETRY_MAX_MS, base * Math.pow(2, Math.min(attempts - 1, 8))) });
    while(retries.size > ROOT_DISCOVERY_STATE_LIMIT) retries.delete(retries.keys().next().value);
}

function rememberDiscoveredRoot(ctx, root){
    const key = discoveredRootKey(root);
    if(discoverySettled(ctx).has(key)) return;
    const work = discoveryWork(ctx);
    work.set(key, root);
    ctx._rootDiscoveryGapSeq = Math.min(...[...work.values()].map(item => item.batchSeq));
}

function discoverySeenCheckpoints(ctx){
    if(!(ctx._rootDiscoverySeenCheckpoints instanceof Map))
        ctx._rootDiscoverySeenCheckpoints = new Map();
    return ctx._rootDiscoverySeenCheckpoints;
}

function rememberDiscoveryCheckpoint(ctx, id, complete = false){
    if(!Number.isSafeInteger(id) || id < 1) return;
    const seen = discoverySeenCheckpoints(ctx);
    const retryMs = Math.max(1000, Number(ctx.announceRetryMs) || 300000);
    seen.delete(id);
    seen.set(id, complete ? Number.MAX_SAFE_INTEGER : Date.now() + retryMs);
    while(seen.size > ROOT_DISCOVERY_STATE_LIMIT) seen.delete(seen.keys().next().value);
}

function rememberSettledRoot(ctx, key, root){
    const settled = discoverySettled(ctx);
    settled.add(key);
    discoveryRetryMap(ctx).delete(key);
    if(root) rememberDiscoveryCheckpoint(ctx, root.discoveryCheckpointId, true);
    while(settled.size > ROOT_DISCOVERY_STATE_LIMIT)
        settled.delete(settled.values().next().value);
    const work = discoveryWork(ctx);
    work.delete(key);
    ctx._rootDiscoveryGapSeq = work.size
        ? Math.min(...[...work.values()].map(item => item.batchSeq)) : null;
}

function discoveryCheckpointDeferred(ctx, id){
    const seen = discoverySeenCheckpoints(ctx);
    const until = seen.get(id);
    if(until === undefined) return false;
    if(until > Date.now()) return true;
    seen.delete(id);
    return false;
}

async function loadDiscoveryCandidates(ctx){
    const network = String(ctx.network || '');
    const newest = await ctx.db.findAnchorRootDiscoveryCheckpoints(
        network, Number.MAX_SAFE_INTEGER, ROOT_DISCOVERY_CHECKPOINT_PAGE);
    const resume = Number.isSafeInteger(ctx._rootDiscoveryResumeBeforeId)
        ? ctx._rootDiscoveryResumeBeforeId : Number.MAX_SAFE_INTEGER;
    let older = [];
    if(resume !== Number.MAX_SAFE_INTEGER)
        older = await ctx.db.findAnchorRootDiscoveryCheckpoints(
            network, resume, ROOT_DISCOVERY_CHECKPOINT_PAGE);
    const candidates = [];
    const queued = new Set();
    for(const candidate of [...(newest || []), ...(older || [])]){
        const id = Number(candidate && candidate.id);
        if(!Number.isSafeInteger(id) || id < 1 || queued.has(id)) continue;
        queued.add(id);
        candidates.push(candidate);
    }
    const continuation = older.length ? older : (resume === Number.MAX_SAFE_INTEGER ? newest : []);
    if(continuation.length >= ROOT_DISCOVERY_CHECKPOINT_PAGE){
        const ids = continuation.map(row => Number(row && row.id))
            .filter(id => Number.isSafeInteger(id) && id > 0);
        ctx._rootDiscoveryResumeBeforeId = ids.length ? Math.min(...ids) : Number.MAX_SAFE_INTEGER;
    } else ctx._rootDiscoveryResumeBeforeId = Number.MAX_SAFE_INTEGER;
    return candidates;
}

async function acceptDiscoveredRoot(ctx, root){
    ctx.recordObservedRootArchiveKey(root.batchSeq, root.author, {
        cp: root.cp, rowRoot: root.rowRoot, rowCount: root.rowCount, matchCount: root.matchCount
    });
    const key = ctx.observedRootArchiveKey(root.batchSeq, root.author);
    if(!key) return false;
    key.doge_block = root.dogeBlock;
    ctx.recordObservedArchiveLeader(root.batchSeq, root.author, root.cp);
    if(typeof ctx.noteConsumedBatchSeq === 'function')
        ctx.noteConsumedBatchSeq(root.batchSeq, 'buried root discovery', 'chain:' + root.txid);
    if(typeof ctx.requestRootArchiveRows !== 'function') return false;
    return ctx.requestRootArchiveRows({
        network: root.cp.network, row_root: root.rowRoot, author: root.author,
        batch_seq: root.batchSeq, row_count: root.rowCount, match_count: root.matchCount,
        anchor_txid: root.txid, doge_block: root.dogeBlock, chain: root.cp.chain,
        block_index: root.cp.block_index, checkpoint_seq: root.cp.checkpoint_seq
    });
}

async function settleOldestDiscoveredRoot(ctx){
    const work = discoveryWork(ctx);
    const ordered = [...work.entries()].sort((a, b) =>
        a[1].batchSeq - b[1].batchSeq || a[0].localeCompare(b[0]));
    let settled = 0;
    for(const [key, root] of ordered){
        if(ctx.db && typeof ctx.db.getAnchorRootBatch === 'function'){
            const held = await ctx.db.getAnchorRootBatch(root.cp.network, root.rowRoot);
            if(held && held.some(row => String(row.status) === 'anchored')){
                rememberSettledRoot(ctx, key, root);
                settled++;
                continue;
            }
        }
        const action = {
            network: root.cp.network, row_root: root.rowRoot, author: root.author,
            batch_seq: root.batchSeq, row_count: root.rowCount, match_count: root.matchCount,
            anchor_txid: root.txid, doge_block: root.dogeBlock, chain: root.cp.chain,
            block_index: root.cp.block_index, checkpoint_seq: root.cp.checkpoint_seq
        };
        if(typeof ctx.rootArchiveRowsRequestPending === 'function' &&
           ctx.rootArchiveRowsRequestPending(action)) return settled;
        if(!discoveredRootDue(ctx, key)) return settled;
        await acceptDiscoveredRoot(ctx, root);
        backoffDiscoveredRoot(ctx, key);
        return settled;
    }
    return settled;
}

async function advancePending(ctx){
    const pending = ctx._rootDiscoveryPending;
    const params = { txid: pending.txid };
    if(pending.after !== null) params.after_action_index = pending.after;
    let response;
    try {
        response = await ctx.indexerCall('DOGE', 'getanchorconfirmations', params);
    } catch(_error){ return { calls: 0, stop: true }; }
    if(!response || !Array.isArray(response.anchors)){
        rememberDiscoveryCheckpoint(ctx, pending.checkpointId);
        ctx._rootDiscoveryPending = null;
        return { calls: 1 };
    }
    pending.anchors.push(...response.anchors);
    if(response.truncated === true){
        const next = Number(response.next_after_action_index);
        if(!Number.isSafeInteger(next) || next < 0 ||
           (pending.after !== null && next <= pending.after)){
            rememberDiscoveryCheckpoint(ctx, pending.checkpointId);
            ctx._rootDiscoveryPending = null;
            return { calls: 1 };
        }
        pending.after = next;
        if(++pending.pages >= ROOT_DISCOVERY_PAGE_LIMIT){
            rememberDiscoveryCheckpoint(ctx, pending.checkpointId);
            ctx._rootDiscoveryPending = null;
        }
        return { calls: 1 };
    }
    ctx._rootDiscoveryPending = null;
    const root = discoveryRoot(pending.anchors, pending.txid, ctx.dogeConfirmations);
    rememberDiscoveryCheckpoint(ctx, pending.checkpointId);
    if(root){
        root.discoveryCheckpointId = pending.checkpointId;
        rememberDiscoveredRoot(ctx, root);
    }
    return { calls: 1 };
}

async function beginCandidate(ctx, candidate){
    const id = Number(candidate.id);
    if(discoveryCheckpointDeferred(ctx, id)) return { calls: 0 };
    const cp = validDiscoveryCheckpoint(candidate);
    if(!cp){ rememberDiscoveryCheckpoint(ctx, id); return { calls: 0 }; }
    let txid = validTxid(candidate.anchor_txid);
    if(!txid){
        let response;
        try {
            response = await ctx.indexerCall('DOGE', 'getanchoraction', {
                chain: cp.chain, network: cp.network, block_index: cp.block_index,
                checkpoint_seq: cp.checkpoint_seq, version: 3
            });
        } catch(_error){
            ctx._rootDiscoveryCandidates.unshift(candidate);
            return { calls: 0, stop: true };
        }
        if(!response || !response.exists || Number(response.version) !== 3 ||
           /^invalid/i.test(String(response.status || ''))){
            rememberDiscoveryCheckpoint(ctx, id);
            return { calls: 1 };
        }
        txid = validTxid(response.txid);
        if(txid) ctx._rootDiscoveryPending = {
            txid, after: null, pages: 0, anchors: [], checkpointId: id
        }; else rememberDiscoveryCheckpoint(ctx, id);
        return { calls: 1 };
    }
    ctx._rootDiscoveryPending = {
        txid, after: null, pages: 0, anchors: [], checkpointId: id
    };
    return { calls: 0 };
}

const methods = {
    async runRootArchiveDiscovery(callLimit = ROOT_DISCOVERY_CALL_LIMIT){
        if(!this.db || typeof this.db.findAnchorRootDiscoveryCheckpoints !== 'function' ||
           !this.indexers || !this.indexers.DOGE || !this.indexers.DOGE.url) return 0;
        let calls = 0;
        if(!Array.isArray(this._rootDiscoveryCandidates) || !this._rootDiscoveryCandidates.length)
            this._rootDiscoveryCandidates = await loadDiscoveryCandidates(this);
        while(calls < callLimit){
            let result;
            if(this._rootDiscoveryPending) result = await advancePending(this);
            else {
                const candidate = this._rootDiscoveryCandidates.shift();
                if(!candidate) break;
                result = await beginCandidate(this, candidate);
            }
            calls += result.calls;
            if(result.stop) break;
        }
        return settleOldestDiscoveredRoot(this);
    }
};

module.exports = { methods, discoveryRoot };
