'use strict';

// Copyright (c) 2025-2026 Dankest, LLC
// Based on XChain Platform by Dankest, LLC - https://dankest.llc
//
// SPDX-License-Identifier: AGPL-3.0-or-later

// Snapshot checkpoints this hub missed, fetched from signer-set peers.
//
// A finalized snapshot checkpoint reaches a hub only through its round leader's one
// XSNP_FINALIZED broadcast. A hub that was disconnected, restarting or one block shallow
// when it arrived would otherwise answer 404 for that snapshot block forever, and a hub
// outside the signer set never leads a round of its own to recover it. It cannot ask over
// P2P either, because its envelopes are held, so it asks each peer's hub-DB feed over HTTP
// as peer catch-up does. Every answer goes through persistFinalizedVerdict, the same check
// a broadcast gets, so a peer can withhold a checkpoint but never plant one.
//
// Bounded per tick: at most SCAN_PAGES reads of the uncheckpointed list, one request to one
// peer for at most BATCH_LIMIT snapshot blocks, and no request within REQUEST_SPACING_MS of
// the last. Oldest missing first from a cursor that sweeps forward and wraps, so blocks no
// peer holds (each waits out its own doubling delay) never hide newer ones.

const nodeUtil = require('node:util');
const gateRegistry = require('../../../consensus/gate_registry.js');
const { CANONICAL_REORG_BUFFER } = require('../../../consensus/snapshot_reorg_buffer.js');
const { snapshotCheckpointBlock } = require('../../../consensus/snapshot_checkpoint/canonical.js');
const { getLogger } = require('../../../observability');
const { connectedSignerPeers } = require('../../../peers/hub_db/signer_peers.js');
const { peerFeedUrl, requestJson } = require('../../../peers/hub_db/peer_feed_http.js');
const { createPeerFeedBackoff } = require('../../../peers/hub_db/peer_feed_backoff.js');
const { COSIGN_REFUSAL } = require('../cosign_policy.js');
const { buildSnapshotFinalized } = require('../finalized_message.js');
const snapshotRound = require('../round.js');

const logger = getLogger();
const SCAN_LIMIT = 100;
const SCAN_PAGES = 10;
const BATCH_LIMIT = 25;
// A block is asked for only once the BTC tip is this far past its due height, so the
// round that is finalizing it has had a block to broadcast first.
const GRACE_BLOCKS = 1;
const REQUEST_SPACING_MS = 10000;
const REQUEST_TIMEOUT_MS = 15000;
const PEER_RETRY_MS = 60000;
const PEER_RETRY_MAX_MS = 30 * 60000;
const BLOCK_RETRY_MAX_MS = 60 * 60000;
const DEFERRED_LIMIT = 4096;
const WARN_INTERVAL_MS = 60000;

function catchupState(engine) {
    if (!engine.snapshotCatchup) {
        engine.snapshotCatchup = {
            cursor: null,
            rotation: 0,
            nextRequestAt: 0,
            lastWarnAt: 0,
            deferred: new Map(),
            peerBackoff: createPeerFeedBackoff({
                retryIntervalMs: PEER_RETRY_MS, maxRetryIntervalMs: PEER_RETRY_MAX_MS,
            }),
            stats: { requests: 0, stored: 0, shallow: 0, unserved: 0, failures: 0, refused: {} },
        };
    }
    return engine.snapshotCatchup;
}

function feedKey(engine) {
    const catchup = engine.hub && engine.hub.peerCatchup;
    return catchup && typeof catchup.feedKey === 'string' ? catchup.feedKey : '';
}

// Due here means buried past the checkpoint depth plus the grace, on both BTC heights.
function dueForCatchup(engine, snapshotBlock, heights) {
    if (!engine.gateActive(snapshotBlock)) return false;
    const blockIndex = snapshotCheckpointBlock(snapshotBlock, engine.network);
    const depth = blockIndex + engine.confirmations + GRACE_BLOCKS;
    return Number.isSafeInteger(blockIndex) && blockIndex >= 0 &&
        Number(heights.committedHeight) >= depth && Number(heights.chainHeight) >= depth;
}

function isDeferred(state, snapshotBlock, now) {
    const entry = state.deferred.get(snapshotBlock);
    return Boolean(entry) && now < entry.nextAt;
}

// A block no peer served, or one a peer served wrongly, waits a doubling delay.
function deferBlock(engine, state, snapshotBlock, now) {
    const previous = state.deferred.get(snapshotBlock);
    const delayMs = previous ? Math.min(previous.delayMs * 2, BLOCK_RETRY_MAX_MS) : engine.pollMs;
    state.deferred.delete(snapshotBlock);
    state.deferred.set(snapshotBlock, { delayMs, nextAt: now + delayMs });
    while (state.deferred.size > DEFERRED_LIMIT)
        state.deferred.delete(state.deferred.keys().next().value);
}

// The oldest due snapshot blocks missing here and not waiting out a delay, from the cursor.
async function nextBatch(engine, state, heights, now) {
    const gate = engine.gateHeight();
    if (gate === gateRegistry.UNARMED) return [];
    let from = Number.isSafeInteger(state.cursor) && state.cursor > gate ? state.cursor : gate;
    const batch = [];
    for (let page = 0; page < SCAN_PAGES; page++) {
        const rows = await engine.db.listUncheckpointedSnapshotBlocks(
            engine.network, from, CANONICAL_REORG_BUFFER, SCAN_LIMIT);
        const blocks = (Array.isArray(rows) ? rows : [])
            .map(row => Number(row && typeof row === 'object' ? row.snapshot_block : row))
            .filter(block => Number.isSafeInteger(block) && block >= from)
            .sort((left, right) => left - right);
        let reachedTip = false;
        for (const snapshotBlock of blocks) {
            if (!dueForCatchup(engine, snapshotBlock, heights)) { reachedTip = true; break; }
            if (isDeferred(state, snapshotBlock, now)) continue;
            batch.push(snapshotBlock);
            if (batch.length >= BATCH_LIMIT) {
                state.cursor = snapshotBlock + 1;
                return batch;
            }
        }
        if (reachedTip || blocks.length < SCAN_LIMIT) {
            state.cursor = null;
            return batch;
        }
        from = blocks[blocks.length - 1] + 1;
        state.cursor = from;
    }
    return batch;
}

function nextPeer(engine, state) {
    const peers = connectedSignerPeers(engine.peerManager)
        .filter(peer => peer.feedUrl && !state.peerBackoff.isBackedOff(peer.feedUrl));
    if (peers.length === 0) return null;
    const peer = peers[state.rotation % peers.length];
    state.rotation = (state.rotation + 1) % Number.MAX_SAFE_INTEGER;
    return peer;
}

// The same transport policy as peer catch-up: the feed key goes only to a trusted feed URL,
// and an untrusted one is resolved through the public-address guard off regtest.
function fetchCheckpoints(engine, peer, blocks) {
    const url = peerFeedUrl(peer.feedUrl, 'snapshot_checkpoints', 0, blocks.length);
    url.search = '';
    url.searchParams.set('snapshot_blocks', blocks.join(','));
    const trusted = peer.trustedFeedUrl === true;
    return requestJson(url, trusted ? feedKey(engine) : '', REQUEST_TIMEOUT_MS, {
        guardDestination: !trusted && String(engine.network).toLowerCase() !== 'regtest',
        sendKey: trusted,
    });
}

// The served entries by checkpoint block; an entry for any other block is ignored.
function servedByBlock(reply) {
    const served = new Map();
    const entries = reply && Array.isArray(reply.checkpoints) ? reply.checkpoints : [];
    for (const entry of entries) {
        const blockIndex = entry && entry.cp && entry.cp.block_index;
        if (Number.isSafeInteger(blockIndex) && !served.has(blockIndex)) served.set(blockIndex, entry);
    }
    return served;
}

function warnThrottled(state, now, line) {
    if (now - state.lastWarnAt < WARN_INTERVAL_MS) return;
    state.lastWarnAt = now;
    logger.warn(line);
}

// The finalize message is rebuilt from this hub's own snapshot block, never the peer's echo.
async function verifyServed(engine, snapshotBlock, entry) {
    let message;
    try {
        message = buildSnapshotFinalized(snapshotBlock, entry.cp, entry.signatures);
    } catch (e) {
        return { stored: false, refusal: COSIGN_REFUSAL.MALFORMED, localUnavailable: false };
    }
    return snapshotRound.persistFinalizedVerdict(engine, message);
}

// Store each served checkpoint that verifies; returns whether the peer served a bad one.
async function settleBatch(engine, state, peer, batch, served, now) {
    let peerFault = false;
    for (const snapshotBlock of batch) {
        const entry = served.get(snapshotCheckpointBlock(snapshotBlock, engine.network));
        if (!entry) {
            state.stats.unserved += 1;
            deferBlock(engine, state, snapshotBlock, now);
            continue;
        }
        const verdict = await verifyServed(engine, snapshotBlock, entry);
        if (verdict.stored) {
            state.stats.stored += 1;
            state.deferred.delete(snapshotBlock);
            logger.info('SnapshotCheckpointEngine: stored BTC/' + engine.network + ' snapshot ' +
                snapshotBlock + ' checkpoint served by ' + peer.feedUrl);
            continue;
        }
        // A view too shallow to judge, or a local read that failed, is this hub's own state.
        if (verdict.refusal === COSIGN_REFUSAL.SHALLOW || verdict.localUnavailable) {
            state.stats.shallow += 1;
            continue;
        }
        peerFault = true;
        state.stats.refused[verdict.refusal] = Number(state.stats.refused[verdict.refusal] || 0) + 1;
        deferBlock(engine, state, snapshotBlock, now);
        logger.warn('SnapshotCheckpointEngine: refused BTC/' + engine.network + ' snapshot ' +
            snapshotBlock + ' checkpoint served by ' + peer.feedUrl + ': ' + verdict.refusal);
    }
    return peerFault;
}

// One bounded pass: returns how many missed checkpoints it stored.
async function catchUpMissedCheckpoints(engine, now = Date.now()) {
    if (!engine.db || typeof engine.db.listUncheckpointedSnapshotBlocks !== 'function') return 0;
    const state = catchupState(engine);
    if (now < state.nextRequestAt) return 0;
    const peer = nextPeer(engine, state);
    if (!peer) return 0;
    const heights = await engine.btcHeights() || {};
    const batch = await nextBatch(engine, state, heights, now);
    if (batch.length === 0) return 0;

    state.nextRequestAt = now + REQUEST_SPACING_MS;
    state.stats.requests += 1;
    let reply;
    try {
        reply = await fetchCheckpoints(engine, peer, batch);
    } catch (error) {
        state.stats.failures += 1;
        state.peerBackoff.noteFailure(peer.feedUrl, error);
        warnThrottled(state, now, nodeUtil.format('SnapshotCheckpointEngine: checkpoint catch-up from ' +
            peer.feedUrl + ' failed:', error && error.message ? error.message : error));
        return 0;
    }
    const storedBefore = state.stats.stored;
    if (await settleBatch(engine, state, peer, batch, servedByBlock(reply), now))
        state.peerBackoff.noteFailure(peer.feedUrl, null);
    else state.peerBackoff.noteSuccess(peer.feedUrl);
    return state.stats.stored - storedBefore;
}

module.exports = {
    BATCH_LIMIT,
    GRACE_BLOCKS,
    REQUEST_SPACING_MS,
    catchUpMissedCheckpoints,
};
