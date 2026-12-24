/*********************************************************************
 * Copyright (c) 2025-2026 Dankest, LLC
 * SPDX-License-Identifier: AGPL-3.0-or-later
 * XChain Hub - row-root archive validation and persistence
 ********************************************************************/

'use strict';

const { canonicalMerkle } = require('./merkle_source.js');
const { rootBackfillIds } = require('./root_backfill.js');
const { rowKey } = require('../../../../consensus/archive_row/row_key.js');
const { getLogger } = require('../../../../observability');
const logger = getLogger();
const { ANCHOR_ROOT_MAX_ROWS, ARCHIVE_MAX_JSON_BYTES } = require('../../constants.js');
const ROOT = /^[0-9a-f]{64}$/;
const AUTHOR = /^[A-Za-z0-9]{1,64}$/;
const NETWORKS = new Set(['mainnet', 'testnet', 'regtest']);
const STATUSES = new Set(['proposed', 'signed', 'anchored', 'abandoned']);
const REQUEST_TTL_MS = 5 * 60 * 1000;
const ROOT_SERVE_CACHE_MAX = 16 * 1024 * 1024;

function pruneServeCache(ctx, now) {
    if (!(ctx.anchorRootServeCache instanceof Map)) ctx.anchorRootServeCache = new Map();
    let bytes = 0;
    for (const [key, entry] of ctx.anchorRootServeCache) {
        if (now - entry.at >= REQUEST_TTL_MS) ctx.anchorRootServeCache.delete(key);
        else bytes += entry.body.length;
    }
    ctx.anchorRootServeCacheBytes = bytes;
}

async function servedRootBody(ctx, network, rowRoot) {
    const now = Date.now();
    pruneServeCache(ctx, now);
    const key = network + '|' + rowRoot;
    let cached = ctx.anchorRootServeCache.get(key);
    if (cached) {
        cached.at = now;
        return cached;
    }
    const found = await ctx.db.getAnchorRootBatch(network, rowRoot);
    if (!found || !found.length) return null;
    const row = found[0];
    const body = Buffer.from(String(row.body_json), 'utf8');
    if (body.length > ROOT_SERVE_CACHE_MAX) return null;
    while (ctx.anchorRootServeCache.size &&
           ctx.anchorRootServeCacheBytes + body.length > ROOT_SERVE_CACHE_MAX) {
        const oldest = ctx.anchorRootServeCache.keys().next().value;
        const evicted = ctx.anchorRootServeCache.get(oldest);
        ctx.anchorRootServeCache.delete(oldest);
        ctx.anchorRootServeCacheBytes -= evicted.body.length;
    }
    cached = { row, body, at: now };
    ctx.anchorRootServeCache.set(key, cached);
    ctx.anchorRootServeCacheBytes += body.length;
    return cached;
}

function archiveMaterial(bodyJson) {
    if (typeof bodyJson !== 'string') throw new Error('archive body must be its exact JSON string');
    let body;
    try { body = JSON.parse(bodyJson); } catch (_) { throw new Error('archive body is not valid JSON'); }
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('archive body must be an object');
    const merkle = canonicalMerkle();
    const rows = [];
    for (const kind of merkle.ARCHIVE_ROW_KINDS) {
        if (body[kind] == null) continue;
        if (!Array.isArray(body[kind])) throw new Error('archive body ' + kind + ' must be an array');
        for (const row of body[kind]) {
            if (!row || typeof row !== 'object' || Array.isArray(row))
                throw new Error('archive body ' + kind + ' contains a non-object row');
            rows.push({ kind, rowKey: rowKey(kind, row), rowJson: JSON.stringify(row) });
        }
    }
    if (rows.length === 0) throw new Error('archive root batch has no rows');
    const leaves = merkle.archiveRowLeaves(body);
    if (leaves.length !== rows.length) throw new Error('archive row enumeration differs from the canonical leaves');
    rows.forEach((row, index) => { row.leafHash = leaves[index]; });
    return { body, rows, rowRoot: merkle.toHex(merkle.fixedMerkleRoot(leaves)) };
}

function normalizedArchive(details, status) {
    const network = String(details && details.network || '');
    const rowRoot = String(details && details.rowRoot || '');
    const author = String(details && details.author || '');
    const batchSeq = Number(details && details.batchSeq);
    const rowCount = Number(details && details.rowCount);
    const matchCount = Number(details && details.matchCount);
    const cp = details && details.cp || {};
    const chainValue = details && details.chain != null ? details.chain : cp.chain;
    const blockValue = details && details.blockIndex != null ? details.blockIndex : cp.block_index;
    const seqValue = details && details.checkpointSeq != null ? details.checkpointSeq : cp.checkpoint_seq;
    const hasCheckpoint = chainValue != null || blockValue != null || seqValue != null;
    const chain = hasCheckpoint ? String(chainValue || '') : null;
    const blockIndex = hasCheckpoint ? Number(blockValue) : null;
    const checkpointSeq = hasCheckpoint ? Number(seqValue) : null;
    if (!NETWORKS.has(network) || !ROOT.test(rowRoot) || !AUTHOR.test(author))
        throw new Error('archive root batch identity is invalid');
    if (!Number.isSafeInteger(batchSeq) || batchSeq < 0 || !Number.isSafeInteger(rowCount) || rowCount < 1 || rowCount > ANCHOR_ROOT_MAX_ROWS ||
        !Number.isSafeInteger(matchCount) || matchCount < 0 || matchCount > rowCount || !STATUSES.has(status))
        throw new Error('archive root batch counts or status are invalid');
    if(hasCheckpoint && (!chain || chain.length > 10 ||
       !Number.isSafeInteger(blockIndex) || blockIndex < 0 ||
       !Number.isSafeInteger(checkpointSeq) || checkpointSeq < 0 ||
       (cp.network != null && String(cp.network) !== network)))
        throw new Error('archive root batch checkpoint identity is invalid');
    return { network, chain, blockIndex, checkpointSeq,
        rowRoot, author, batchSeq, rowCount, matchCount, status,
        bodyJson: details.bodyJson,
        anchorTxid: details.anchorTxid || null,
        dogeBlock: details.dogeBlock };
}

function boundedBodyJson(bodyJson) {
    if (typeof bodyJson !== 'string') throw new Error('archive body must be its exact JSON string');
    if (Buffer.byteLength(bodyJson, 'utf8') > ARCHIVE_MAX_JSON_BYTES)
        throw new Error('archive body exceeds ' + ARCHIVE_MAX_JSON_BYTES + ' bytes');
    return bodyJson;
}

function checkedArchive(details, status) {
    const batch = normalizedArchive(details, status);
    const material = archiveMaterial(boundedBodyJson(batch.bodyJson));
    if (material.rowRoot !== batch.rowRoot) throw new Error('archive body row root differs from announced root');
    if (material.rows.length !== batch.rowCount) throw new Error('archive body row count differs from announced count');
    if (!Array.isArray(material.body.matches) || material.body.matches.length !== batch.matchCount)
        throw new Error('archive body match count differs from announced count');
    if (String(material.body.network) !== batch.network)
        throw new Error('archive body network differs from announced batch');
    const rows = material.rows.map((row, leafIndex) => ({
        network: batch.network, rowRoot: batch.rowRoot, leafIndex,
        kind: row.kind, rowKey: row.rowKey, rowJson: row.rowJson,
        leafHash: row.leafHash.toString('hex')
    }));
    return { batch, rows };
}

async function storeChecked(ctx, checked) {
    const stored = await ctx.db.createAnchorRootBatch(checked.batch, checked.rows);
    if (stored && stored.anchored && typeof ctx.broadcastAnchoredRootBatch === 'function')
        await ctx.broadcastAnchoredRootBatch(checked.batch.network, checked.batch.rowRoot, true);
    return { rowRoot: checked.batch.rowRoot, rowCount: checked.rows.length };
}

function atomicBackfill(expected, ids) {
    return {
        batchSeq: expected.batchSeq, txid: expected.anchorTxid,
        ids: {
            matches: ids.matchIds, calls: ids.callIds,
            rewards: ids.rewardIds.map(reward => ({
                ...reward, has_qualifier: reward.round_qualifier == null ? 0 : 1
            })),
            bridges: ids.bridgeIds, policies: ids.policyIds,
            checkpoints: ids.checkpointIds, prices: ids.priceIds,
            tombstones: ids.tombstoneIds, lists: ids.listIds
        }
    };
}

async function broadcastRootAnchorStamps(ctx, ids, txid) {
    if (!txid || !ids.matchIds.length || !ctx.hub || !ctx.hub.hubDbBroadcaster) return;
    try {
        const rows = await ctx.db.findLiveCrossChainMatchesByMatchIds(
            ids.matchIds.map(match => match.match_id));
        for (const row of rows)
            ctx.hub.hubDbBroadcaster.broadcastMatchAnchorStamp(row.match_id, row.anchor_txid);
    } catch (error) {
        logger.warn('StateAnchorPublisher: anchor-stamp re-broadcast failed ' +
            '(mirrors converge on next bootstrap): ' + error.message);
    }
}

async function settleRootBody(ctx, expected, bodyJson) {
    const checked = checkedArchive({
        network: expected.network, rowRoot: expected.rowRoot, author: expected.author,
        batchSeq: expected.batchSeq, rowCount: expected.rowCount,
        matchCount: expected.matchCount, bodyJson,
        anchorTxid: expected.anchorTxid, dogeBlock: expected.dogeBlock,
        chain: expected.chain, blockIndex: expected.blockIndex,
        checkpointSeq: expected.checkpointSeq, cp: expected.cp
    }, 'anchored');
    const ids = rootBackfillIds(JSON.parse(checked.batch.bodyJson));
    if (ctx.db.pool && typeof ctx.db.pool.getConnection === 'function' &&
            typeof ctx.db.settleAnchorRootBatch === 'function') {
        const stored = await ctx.db.settleAnchorRootBatch(
            checked.batch, checked.rows, atomicBackfill(expected, ids));
        await broadcastRootAnchorStamps(ctx, ids, expected.anchorTxid);
        if (stored && stored.anchored && typeof ctx.broadcastAnchoredRootBatch === 'function')
            await ctx.broadcastAnchoredRootBatch(checked.batch.network, checked.batch.rowRoot, true);
        return { rowRoot: checked.batch.rowRoot, rowCount: checked.rows.length };
    }
    if(typeof ctx.backfillBatch === 'function')
        await ctx.backfillBatch(expected.batchSeq, ids.matchIds, expected.anchorTxid,
            ids.callIds, ids.rewardIds, ids.bridgeIds, ids.policyIds, ids.checkpointIds,
            ids.priceIds, ids.tombstoneIds, ids.listIds);
    return storeChecked(ctx, checked);
}

function expectedAction(action) {
    const request = action || {};
    return normalizedArchive({
        network: request.network, rowRoot: request.row_root, author: request.author,
        batchSeq: request.batch_seq, rowCount: request.row_count, matchCount: request.match_count,
        bodyJson: '{}', anchorTxid: request.anchor_txid, dogeBlock: request.doge_block,
        chain: request.chain, blockIndex: request.block_index,
        checkpointSeq: request.checkpoint_seq,
    }, 'anchored');
}

module.exports = {
    NETWORKS, ROOT, servedRootBody, normalizedArchive, checkedArchive, storeChecked,
    settleRootBody, expectedAction
};
