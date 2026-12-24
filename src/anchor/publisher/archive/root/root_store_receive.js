/*********************************************************************
 * Copyright (c) 2025-2026 Dankest, LLC
 * SPDX-License-Identifier: AGPL-3.0-or-later
 * XChain Hub - row-root body receive path
 ********************************************************************/

'use strict';

const { XANCROWS_REQ, ARCHIVE_MAX_JSON_BYTES } = require('../../constants.js');
const { settleRootBody } = require('./root_store_archive.js');
const {
    REQUEST_TTL_MS, clearPendingTimer, completePending, resetAndRetry,
    armResponderTimeout
} = require('./root_store_transport.js');
const { getLogger } = require('../../../../observability');
const logger = getLogger();
const ROOT_FETCH_BUFFER_MAX = 16 * 1024 * 1024;

function pendingRequest(ctx, envelope, network, rowRoot){
    const requests = ctx.anchorRootRowRequests instanceof Map ? ctx.anchorRootRowRequests : new Map();
    return [...requests.values()].find(entry => entry.network === network &&
        entry.rowRoot === rowRoot && (entry.testHarnessUnbound ||
            entry.responder === String(envelope && envelope.sender || '')));
}

async function acceptBody(ctx, pending, key, bodyJson){
    if(pending.purpose === 'sign'){
        if(!(await ctx.acceptFetchedRootSignBody(pending, bodyJson))){
            resetAndRetry(ctx, key, pending);
            return false;
        }
    } else await settleRootBody(ctx, pending, bodyJson);
    completePending(ctx, key);
    return true;
}

function appendChunk(ctx, pending, key, data){
    const cursor = Number(data.cursor);
    const nextCursor = Number(data.next_cursor);
    if (!Number.isSafeInteger(cursor) || cursor !== pending.nextCursor ||
        !Number.isSafeInteger(nextCursor) || nextCursor <= cursor ||
        typeof data.body_b64 !== 'string') return null;
    const chunk = Buffer.from(data.body_b64, 'base64url');
    if (chunk.length !== nextCursor - cursor ||
        pending.receivedBytes + chunk.length > ARCHIVE_MAX_JSON_BYTES ||
        Number(ctx.anchorRootBufferedBytes || 0) + chunk.length > ROOT_FETCH_BUFFER_MAX) {
        resetAndRetry(ctx, key, pending);
        return false;
    }
    clearPendingTimer(pending);
    pending.chunks.push(chunk);
    pending.receivedBytes += chunk.length;
    ctx.anchorRootBufferedBytes = Number(ctx.anchorRootBufferedBytes || 0) + chunk.length;
    pending.nextCursor = nextCursor;
    pending.requestedAt = Date.now();
    return true;
}

async function handleRows(ctx, envelope) {
    const data = envelope && envelope.data;
    const network = String(data && data.network || '');
    const rowRoot = String(data && data.row_root || '');
    const pending = pendingRequest(ctx, envelope, network, rowRoot);
    const key = pending && pending.requestKey;
    if (!pending || Date.now() - pending.createdAt >= REQUEST_TTL_MS) return false;
    if (Number(data.row_count) !== pending.rowCount ||
        Number(data.match_count) !== pending.matchCount) return false;
    try {
        if (typeof data.body_json === 'string') {
            clearPendingTimer(pending);
            return await acceptBody(ctx, pending, key, data.body_json);
        }
        const appended = appendChunk(ctx, pending, key, data);
        if(appended !== true) return false;
        if (data.done !== true) {
            const request = { network, row_root: rowRoot, cursor: pending.nextCursor };
            if (!ctx.peerManager.sendToPeer(pending.responderAddr, XANCROWS_REQ, request))
                resetAndRetry(ctx, key, pending);
            else armResponderTimeout(ctx, pending);
            return true;
        }
        const bodyJson = Buffer.concat(pending.chunks).toString('utf8');
        return await acceptBody(ctx, pending, key, bodyJson);
    } catch (error) {
        logger.warn('StateAnchorPublisher: refused XANCROWS for ' + network + '/' + rowRoot +
            ' because ' + (error && error.message ? error.message : 'validation failed'));
        resetAndRetry(ctx, key, pending);
        return false;
    }
}

module.exports = { handleRows };
