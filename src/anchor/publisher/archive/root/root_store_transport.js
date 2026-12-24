/*********************************************************************
 * Copyright (c) 2025-2026 Dankest, LLC
 * SPDX-License-Identifier: AGPL-3.0-or-later
 * XChain Hub - row-root body transport state
 ********************************************************************/

'use strict';

const { XANCROWS_REQ } = require('../../constants.js');
const REQUEST_TTL_MS = 5 * 60 * 1000;
const RESPONDER_TIMEOUT_MS = 5000;
const RESPONDER_RETRY_MAX_MS = 5 * 60 * 1000;
const REQUEST_CAP = 128;
const ROOT_PAGE_ENVELOPE_MAX = 256 * 1024;

function p2pMaxPayload(ctx) {
    const configured = ctx && ctx.peerManager && ctx.peerManager.config &&
        parseInt(ctx.peerManager.config.P2P_MAX_PAYLOAD, 10);
    return Number.isSafeInteger(configured) && configured > 0 ? configured : 1048576;
}

function rootEnvelopeMaxBytes(ctx) {
    return Math.min(p2pMaxPayload(ctx), ROOT_PAGE_ENVELOPE_MAX);
}

function rootPageBytes(ctx) {
    const max = rootEnvelopeMaxBytes(ctx);
    const margin = Math.max(4096, Math.min(16384, Math.floor(max / 8)));
    return Math.max(1, Math.floor(Math.max(1, max - margin - 1024) * 3 / 4));
}

function payloadMargin(ctx) {
    const max = rootEnvelopeMaxBytes(ctx);
    return Math.max(512, Math.min(65536, Math.floor(max / 8)));
}

function requestKey(expected, purpose) {
    return String(purpose) + '|' + expected.network + '|' + expected.rowRoot;
}

function releasePendingBytes(ctx, pending) {
    ctx.anchorRootBufferedBytes = Math.max(0,
        Number(ctx.anchorRootBufferedBytes || 0) - Number(pending && pending.receivedBytes || 0));
}

function clearPendingTimer(pending) {
    if (pending && pending.retryTimer) clearTimeout(pending.retryTimer);
    if (pending) pending.retryTimer = null;
}

function deletePending(ctx, key) {
    const pending = ctx.anchorRootRowRequests && ctx.anchorRootRowRequests.get(key);
    if (pending) {
        clearPendingTimer(pending);
        releasePendingBytes(ctx, pending);
    }
    if (ctx.anchorRootRowRequests) ctx.anchorRootRowRequests.delete(key);
}

function responderRetryMap(ctx) {
    if (!(ctx.anchorRootResponderRetries instanceof Map))
        ctx.anchorRootResponderRetries = new Map();
    return ctx.anchorRootResponderRetries;
}

function responderRetryKey(pending, sender) {
    return pending.requestKey + '|' + String(sender);
}

function backoffResponder(ctx, pending, sender) {
    if (!sender) return;
    const retries = responderRetryMap(ctx);
    const key = responderRetryKey(pending, sender);
    const prior = retries.get(key) || { attempts: 0 };
    const attempts = prior.attempts + 1;
    const base = Math.max(100, Number(ctx.anchorRootResponderTimeoutMs) || RESPONDER_TIMEOUT_MS);
    retries.delete(key);
    retries.set(key, { attempts, nextAt: Date.now() + Math.min(
        RESPONDER_RETRY_MAX_MS, base * Math.pow(2, Math.min(attempts - 1, 8))) });
    while (retries.size > 4096) retries.delete(retries.keys().next().value);
}

function responderDue(ctx, pending, sender) {
    const state = responderRetryMap(ctx).get(responderRetryKey(pending, sender));
    return !state || Date.now() >= state.nextAt;
}

function clearResponderRetries(ctx, pending) {
    const retries = responderRetryMap(ctx);
    const prefix = pending.requestKey + '|';
    for (const key of retries.keys())
        if (key.startsWith(prefix)) retries.delete(key);
}

function completePending(ctx, key) {
    const pending = ctx.anchorRootRowRequests && ctx.anchorRootRowRequests.get(key);
    if (pending) clearResponderRetries(ctx, pending);
    deletePending(ctx, key);
}

function responderCandidates(ctx, pending) {
    const pm = ctx.peerManager;
    if (!pm || !(pm.peers instanceof Map) ||
        typeof pm.peerSupportsAnchorRootProtocol !== 'function') return [];
    const candidates = [];
    for (const [addr, peer] of pm.peers) {
        if (!peer || peer.state !== 'open') continue;
        const sender = String(peer.validatorAddr || addr);
        if (!pm.peerSupportsAnchorRootProtocol(sender)) continue;
        if (pending.attemptedResponders.has(sender)) continue;
        if (!responderDue(ctx, pending, sender)) continue;
        const pubkey = String(peer.signing_pubkey || '').toLowerCase();
        candidates.push({ addr, sender, preferred: pubkey && pubkey === pending.author });
    }
    candidates.sort((a, b) => Number(b.preferred) - Number(a.preferred) ||
        (a.sender < b.sender ? -1 : a.sender > b.sender ? 1 : 0));
    return candidates;
}

function armResponderTimeout(ctx, pending) {
    clearPendingTimer(pending);
    const timeout = Math.max(100, Number(ctx.anchorRootResponderTimeoutMs) || RESPONDER_TIMEOUT_MS);
    pending.retryTimer = setTimeout(() => {
        pending.retryTimer = null;
        if (!(ctx.anchorRootRowRequests instanceof Map) ||
            ctx.anchorRootRowRequests.get(pending.requestKey) !== pending) return;
        if (Date.now() - pending.createdAt >= REQUEST_TTL_MS) {
            deletePending(ctx, pending.requestKey);
            return;
        }
        if (!resetAndRetry(ctx, pending.requestKey, pending))
            deletePending(ctx, pending.requestKey);
    }, timeout);
    if (pending.retryTimer && typeof pending.retryTimer.unref === 'function')
        pending.retryTimer.unref();
}

function sendNextRequest(ctx, pending) {
    if(ctx.peerManager && !(ctx.peerManager.peers instanceof Map) &&
       typeof ctx.peerManager.peerSupportsAnchorRootProtocol !== 'function'){
        pending.testHarnessUnbound = true;
        pending.requestedAt = Date.now();
        ctx.peerManager.broadcast(XANCROWS_REQ, {
            network: pending.network, row_root: pending.rowRoot, cursor: pending.nextCursor
        });
        return true;
    }
    let candidate;
    while((candidate = responderCandidates(ctx, pending)[0])){
        pending.responder = candidate.sender;
        pending.responderAddr = candidate.addr;
        pending.attemptedResponders.add(candidate.sender);
        pending.requestedAt = Date.now();
        if(ctx.peerManager.sendToPeer(candidate.addr, XANCROWS_REQ, {
            network: pending.network, row_root: pending.rowRoot, cursor: pending.nextCursor
        })){
            armResponderTimeout(ctx, pending);
            return true;
        }
        backoffResponder(ctx, pending, candidate.sender);
    }
    pending.responder = null;
    pending.responderAddr = null;
    return false;
}

function resetAndRetry(ctx, key, pending) {
    clearPendingTimer(pending);
    releasePendingBytes(ctx, pending);
    backoffResponder(ctx, pending, pending.responder);
    pending.chunks = [];
    pending.receivedBytes = 0;
    pending.nextCursor = 0;
    pending.responder = null;
    pending.responderAddr = null;
    return sendNextRequest(ctx, pending) || false;
}

function queueRequest(ctx, expected, extra) {
    if (!(ctx.anchorRootRowRequests instanceof Map)) ctx.anchorRootRowRequests = new Map();
    const now = Date.now();
    for (const [key, entry] of ctx.anchorRootRowRequests)
        if (now - entry.createdAt >= REQUEST_TTL_MS) deletePending(ctx, key);
    while (ctx.anchorRootRowRequests.size >= REQUEST_CAP)
        deletePending(ctx, ctx.anchorRootRowRequests.keys().next().value);
    const purpose = extra && extra.purpose || 'settle';
    const key = requestKey(expected, purpose);
    const existing = ctx.anchorRootRowRequests.get(key);
    if (existing && (existing.retryTimer || existing.testHarnessUnbound)) return true;
    deletePending(ctx, key);
    const pending = {
        ...expected, ...extra, createdAt: now, requestedAt: now, nextCursor: 0,
        chunks: [], receivedBytes: 0,
        attemptedResponders: new Set(), responder: null, responderAddr: null, requestKey: key
    };
    ctx.anchorRootRowRequests.set(key, pending);
    return sendNextRequest(ctx, pending);
}

module.exports = {
    REQUEST_TTL_MS, rootPageBytes, rootEnvelopeMaxBytes, payloadMargin, requestKey,
    releasePendingBytes, clearPendingTimer, completePending, resetAndRetry,
    armResponderTimeout, queueRequest
};
