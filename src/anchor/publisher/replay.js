/*********************************************************************
 * Copyright © 2025-2026 Dankest, LLC
 * SPDX-License-Identifier: AGPL-3.0-or-later
 * XChain Hub - bounded anchor replay
 ********************************************************************/

'use strict';

const { XANC_BUNDLE_DONE, XANC_FINALIZED } = require('./constants.js');
const { dataFits } = require('./archive/root/frame_budget.js');
const ROOT_REPLAY_LIMIT = 32;
const ROOT_HEARTBEAT_BACKOFFS = 8;

function appendCachedFinalized(ctx, settledSeq, frames){
    if(frames.length === 0 && ctx._lastOwnRootFinalized && settledSeq != null &&
       Number(ctx._lastOwnRootFinalized.batch_seq) > settledSeq)
        frames.push(ctx._lastOwnRootFinalized);
    return frames;
}

function finalizedFrames(ctx, author, settledSeq){
    const frames = [];
    if(author && ctx.db && typeof ctx.peerManager.peerSettledRootSeq === 'function' &&
       typeof ctx.db.findAnchorRootBatchesAnchoredByAuthorAfter === 'function' &&
       typeof ctx.db.findAnchorWrapperCheckpointsByTxids === 'function'){
        return (async () => {
            const batches = settledSeq == null ? [] :
                await ctx.db.findAnchorRootBatchesAnchoredByAuthorAfter(
                    ctx.network, author, settledSeq, ROOT_REPLAY_LIMIT);
            const wrappers = batches.length === 0 ? [] :
                await ctx.db.findAnchorWrapperCheckpointsByTxids(
                    ctx.network, batches.map(batch => String(batch.anchor_txid)));
            const wrapperByTxid = new Map();
            for(const cp of (wrappers || [])){
                const txid = String(cp.anchor_txid || '');
                if(!txid) continue;
                const prior = wrapperByTxid.get(txid);
                if(!prior || (String(prior.chain) !== 'BTC' && String(cp.chain) === 'BTC'))
                    wrapperByTxid.set(txid, cp);
            }
            for(const batch of (batches || [])){
                const cp = wrapperByTxid.get(String(batch.anchor_txid));
                if(!cp) continue;
                const finalized = ctx.rootFinalizedAnnouncement({
                    cp, batchSeq: Number(batch.batch_seq), rowRoot: String(batch.row_root),
                    rowCount: Number(batch.row_count), matchCount: Number(batch.match_count)
                }, String(batch.anchor_txid));
                ctx._lastOwnRootFinalized = finalized;
                frames.push(finalized);
            }
            return appendCachedFinalized(ctx, settledSeq, frames);
        })();
    }
    return appendCachedFinalized(ctx, settledSeq, frames);
}

function loadBundleDone(ctx){
    if(ctx._lastOwnBundleDone || !ctx.identity || !ctx.db ||
       typeof ctx.db.findLatestOwnAnchorBundleSections !== 'function') return;
    return (async () => {
        const sections = await ctx.db.findLatestOwnAnchorBundleSections(ctx.network);
        if(!sections || !sections.length) return;
        const txid = String(sections[0].txid || '');
        const network = String(sections[0].network || '');
        const snapshotBlock = sections.reduce((max, row) =>
            Math.max(max, Number(row.snapshot_block)), 0);
        const announced = {
            network, snapshot_block: snapshotBlock, txid,
            sections: sections.map(row => ({
                chain: String(row.chain), block_index: Number(row.block_index),
                checkpoint_seq: Number(row.checkpoint_seq)
            })), sig_pubkey: ctx.identity.getPubkeyHex().toLowerCase()
        };
        announced.sig = ctx.identity.sign(ctx.bundleDoneCanonical(announced, txid));
        ctx._lastOwnBundleDone = announced;
    })();
}

function sendFinalizedFrames(ctx, peerAddr, frames){
    let replayedRoots = 0;
    for(const finalized of frames){
        if(!dataFits(ctx, XANC_FINALIZED, finalized)) continue;
        if(ctx.peerManager.sendToPeer(peerAddr, XANC_FINALIZED, finalized) !== false)
            replayedRoots++;
    }
    return replayedRoots;
}

async function reannounceLatestOwnAnchor(ctx, peerAddr, options){
    if(!ctx.peerManager || typeof ctx.peerManager.sendToPeer !== 'function') return;
    const heartbeatReplay = !!(options && options.heartbeat);
    const author = ctx.identity ? ctx.identity.getPubkeyHex().toLowerCase() : null;
    const settledSeq = author && typeof ctx.peerManager.peerSettledRootSeq === 'function'
        ? ctx.peerManager.peerSettledRootSeq(peerAddr, author) : null;
    if(heartbeatReplay && settledSeq == null) return;
    if(heartbeatReplay){
        if(!(ctx._rootHeartbeatReplay instanceof Map)) ctx._rootHeartbeatReplay = new Map();
        const prior = ctx._rootHeartbeatReplay.get(peerAddr);
        if(prior && prior.floor === settledSeq && Date.now() < prior.nextAt) return;
    }
    const loadingFrames = finalizedFrames(ctx, author, settledSeq);
    const frames = loadingFrames && typeof loadingFrames.then === 'function'
        ? await loadingFrames : loadingFrames;
    if(heartbeatReplay && frames.length === 0) return;
    const loadingBundle = loadBundleDone(ctx);
    if(loadingBundle && typeof loadingBundle.then === 'function') await loadingBundle;
    if(ctx._lastOwnBundleDone && dataFits(ctx, XANC_BUNDLE_DONE, ctx._lastOwnBundleDone))
        ctx.peerManager.sendToPeer(peerAddr, XANC_BUNDLE_DONE, ctx._lastOwnBundleDone);
    const replayedRoots = sendFinalizedFrames(ctx, peerAddr, frames);
    if(heartbeatReplay && replayedRoots > 0){
        const heartbeatMs = parseInt(ctx.peerManager.config &&
            ctx.peerManager.config.P2P_HEARTBEAT_INTERVAL, 10) || 15000;
        ctx._rootHeartbeatReplay.set(peerAddr, {
            floor: settledSeq, nextAt: Date.now() + heartbeatMs * ROOT_HEARTBEAT_BACKOFFS
        });
    }
}

module.exports = { reannounceLatestOwnAnchor };
