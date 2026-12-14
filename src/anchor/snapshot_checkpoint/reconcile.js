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
 *********************************************************************/

'use strict';

const nodeUtil = require('node:util');
const { getLogger } = require('../../observability');
const {
    learnBtcChainId, readIndexerChainId, CHAIN_IDENTITY_READS,
} = require('./chain_identity.js');
const { lowerDueScanFloor } = require('./checkpoint_due.js');
const { snapshotCheckpointFromBlockHashes } = require('./payload.js');

const logger = getLogger();
const RECONCILE_WINDOW = 16;
const RECONCILE_PAGE_SIZE = 50;
const RECONCILE_FAILURE_LIMIT = 3;
const RECONCILE_INVALIDATION_LIMIT = 3;
const RECONCILE_PENDING_LIMIT = RECONCILE_INVALIDATION_LIMIT + 1;
// A pass makes up to two identity reads (a learn read that fails is read again before the
// identity check), then the window and the pending confirmations.
const RECONCILE_RPC_LIMIT = 2 * CHAIN_IDENTITY_READS + RECONCILE_WINDOW + RECONCILE_PENDING_LIMIT;
const HEX_64 = /^[0-9a-f]{64}$/i;

function checkpointPayloadMatches(left, right) {
    return !!left && !!right &&
        typeof left.block_hash === 'string' &&
        left.block_hash.toLowerCase() === right.block_hash &&
        typeof left.state_root === 'string' &&
        left.state_root.toLowerCase() === right.state_root &&
        Number(left.state_root_version) === right.state_root_version;
}

function mismatchFingerprint(stored, canonical) {
    return [stored.block_hash, stored.state_root, stored.state_root_version,
        canonical.block_hash, canonical.state_root, canonical.state_root_version]
        .join('|').toLowerCase();
}

async function captureReconcileChainIdentity(engine) {
    if (engine.reconcileChainId || !engine.db || typeof engine.db.getChainId !== 'function') return;
    try {
        const stored = await engine.db.getChainId('BTC', engine.network);
        if (typeof stored === 'string' && HEX_64.test(stored))
            engine.reconcileChainId = stored.toLowerCase();
    } catch (_) { /* learnBtcChainId retains its own guarded fallback */ }
}

async function learnReconcileChainIdentity(engine) {
    await engine.captureReconcileChainIdentity();
    const learned = await learnBtcChainId(engine);
    if (learned && (!engine.reconcileChainId || engine.network === 'regtest'))
        engine.reconcileChainId = learned;
    return learned;
}

async function reconcileChainIdentity(engine) {
    const learned = await engine.learnReconcileChainIdentity();
    const expected = engine.reconcileChainId || learned;
    if (!expected) {
        logger.warn('SnapshotCheckpointEngine: checkpoint reconcile deferred without a ' +
            'learned BTC/' + engine.network + ' chain id');
        return false;
    }
    const alreadyVerified = engine.reconcileIdentityReady === true;
    engine.reconcileIdentityReady = false;
    const actual = alreadyVerified
        ? engine.reconcileIdentityActual
        : await readIndexerChainId(engine);
    engine.reconcileIdentityActual = null;
    if (!actual) {
        logger.warn('SnapshotCheckpointEngine: checkpoint reconcile deferred because the ' +
            'BTC/' + engine.network + ' indexer identity is unavailable');
        return false;
    }
    if (actual !== expected) {
        logger.error('SnapshotCheckpointEngine: checkpoint reconcile stopped for BTC/' +
            engine.network + ' indexer chain identity mismatch');
        return false;
    }
    return true;
}

function reconcileContext() {
    return {
        observedAt: Date.now(),
        invalidatedCount: 0,
        consecutiveFailures: 0,
        stop: false,
    };
}

async function reconcileOneHeight(engine, blockIndex, context) {
    const stored = await engine.db.getSnapshotCheckpoint('BTC', engine.network, blockIndex);
    await engine.reconcileTargets([{ block_index: blockIndex, stored }], context);
}

async function reconcileFull(engine, context) {
    const seen = new Set();
    let beforeBlockIndex;
    while (!context.stop) {
        const rows = await engine.db.listActiveSnapshotCheckpoints('BTC', engine.network, {
            beforeBlockIndex,
            limit: RECONCILE_PAGE_SIZE,
        });
        if (!Array.isArray(rows) || rows.length === 0) break;
        for (const row of rows) seen.add(Number(row.block_index));
        await engine.reconcileTargets(rows.map(stored => ({
            block_index: Number(stored.block_index), stored,
        })), context);
        const cursor = Number(rows[rows.length - 1].block_index);
        if (rows.length < RECONCILE_PAGE_SIZE || !Number.isSafeInteger(cursor) ||
            cursor <= 0) break;
        beforeBlockIndex = cursor;
    }
    if (context.stop) return;
    const heldOnly = engine.signedRecord.entries(engine.network)
        .filter(held => !seen.has(held.block_index));
    await engine.reconcileTargets(heldOnly.map(held => ({
        block_index: held.block_index, stored: null,
    })), context);
}

function windowTargets(engine, rows, minBlockIndex, chainHeight) {
    const targets = new Map();
    for (const stored of rows || []) {
        const blockIndex = Number(stored && stored.block_index);
        if (Number.isSafeInteger(blockIndex) && blockIndex >= minBlockIndex &&
            blockIndex <= chainHeight) targets.set(blockIndex, { block_index: blockIndex, stored });
    }
    for (const held of engine.signedRecord.entries(engine.network)) {
        if (held.block_index >= minBlockIndex && held.block_index <= chainHeight &&
            !targets.has(held.block_index)) {
            targets.set(held.block_index, { block_index: held.block_index, stored: null });
        }
    }
    return targets;
}

function pendingIndexes(engine, targets) {
    const pending = [];
    const indexes = new Set();
    for (const mismatch of [
        ...engine.reconcileMismatches.values(),
        ...engine.reconcileFenceMismatches.values(),
    ]) {
        const blockIndex = Number(mismatch && mismatch.blockIndex);
        if (mismatch && mismatch.network === engine.network &&
            Number.isSafeInteger(blockIndex) && blockIndex >= 0 &&
            !targets.has(blockIndex) && !indexes.has(blockIndex)) {
            indexes.add(blockIndex);
            pending.push(blockIndex);
            if (pending.length >= RECONCILE_PENDING_LIMIT) break;
        }
    }
    return pending;
}

async function appendPendingTargets(engine, targets, newest) {
    for (const blockIndex of pendingIndexes(engine, targets)) {
        const stored = await engine.db.getSnapshotCheckpoint(
            'BTC', engine.network, blockIndex);
        newest.push({ block_index: blockIndex, stored });
    }
}

async function reconcileWindow(engine, context) {
    const heights = await engine.btcHeights() || {};
    const chainHeight = Number(heights.chainHeight);
    if (!Number.isSafeInteger(chainHeight) || chainHeight < 0) {
        logger.warn('SnapshotCheckpointEngine: checkpoint reconcile deferred without a ' +
            'BTC/' + engine.network + ' chain height');
        return;
    }
    const minBlockIndex = Math.max(0, chainHeight - RECONCILE_WINDOW + 1);
    const rows = await engine.db.listActiveSnapshotCheckpoints('BTC', engine.network, {
        minBlockIndex,
        maxBlockIndex: chainHeight,
        limit: RECONCILE_WINDOW,
    });
    const targets = windowTargets(engine, rows, minBlockIndex, chainHeight);
    const newest = [...targets.values()]
        .sort((left, right) => right.block_index - left.block_index)
        .slice(0, RECONCILE_WINDOW);
    await appendPendingTargets(engine, targets, newest);
    await engine.reconcileTargets(newest, context);
}

async function reconcileStoredCheckpoints(engine, options = {}) {
    if (typeof engine.db.listActiveSnapshotCheckpoints !== 'function' ||
        typeof engine.db.invalidateSnapshotCheckpoint !== 'function') return 0;
    if (!await engine.reconcileChainIdentity()) return 0;

    const context = reconcileContext();
    const oneHeight = Number(options.blockIndex);
    if (Number.isSafeInteger(oneHeight) && oneHeight >= 0) {
        await reconcileOneHeight(engine, oneHeight, context);
    } else if (options.full === true) {
        await reconcileFull(engine, context);
    } else {
        await reconcileWindow(engine, context);
    }
    return context.invalidatedCount;
}

async function reconcileCheckpointHeight(engine, blockIndex) {
    const height = Number(blockIndex);
    if (!Number.isSafeInteger(height) || height < 0) return 0;
    const key = engine.network + '|' + height;
    const now = Date.now();
    const previous = engine.peerReconcileAt.get(key);
    if (previous !== undefined && now - previous < engine.pollMs) return 0;
    engine.peerReconcileAt.set(key, now);
    while (engine.peerReconcileAt.size > 512)
        engine.peerReconcileAt.delete(engine.peerReconcileAt.keys().next().value);
    return engine.reconcileStoredCheckpoints({ blockIndex });
}

async function reconcileTargets(engine, targets, context) {
    for (const target of targets) {
        if (context.stop) break;
        const blockIndex = Number(target && target.block_index);
        if (!Number.isSafeInteger(blockIndex) || blockIndex < 0) continue;
        try {
            await engine.reconcileTarget(target.stored, blockIndex, context);
        } catch (error) {
            context.consecutiveFailures += 1;
            logger.warn(nodeUtil.format(
                'SnapshotCheckpointEngine: could not reconcile BTC/' + engine.network + '/' +
                blockIndex + ':', error && error.message));
            if (context.consecutiveFailures >= RECONCILE_FAILURE_LIMIT) {
                context.stop = true;
                logger.error('SnapshotCheckpointEngine: checkpoint reconcile stopped after ' +
                    RECONCILE_FAILURE_LIMIT + ' consecutive failures');
            }
        }
    }
}

function reconcileSignedFence(engine, canonical, blockIndex, context) {
    const mismatchKey = engine.network + '|' + blockIndex;
    const held = engine.signedRecord.held(engine.network, blockIndex);
    if (!held || checkpointPayloadMatches(held, canonical)) {
        engine.reconcileFenceMismatches.delete(mismatchKey);
        return;
    }
    const fingerprint = mismatchFingerprint(held, canonical);
    const previous = engine.reconcileFenceMismatches.get(mismatchKey);
    if (!previous || previous.fingerprint !== fingerprint) {
        engine.reconcileFenceMismatches.set(mismatchKey, {
            fingerprint,
            observedAt: context.observedAt,
            network: engine.network,
            blockIndex,
        });
    } else if (context.observedAt - previous.observedAt >= engine.pollMs) {
        engine.signedRecord.forget(engine.network, blockIndex);
        engine.reconcileFenceMismatches.delete(mismatchKey);
        logger.warn('SnapshotCheckpointEngine: cleared stale signed payload for BTC/' +
            engine.network + '/' + blockIndex);
    }
}

async function invalidateStoredMismatch(engine, stored, blockIndex, context, mismatchKey) {
    if (context.invalidatedCount >= RECONCILE_INVALIDATION_LIMIT) {
        context.stop = true;
        logger.error('SnapshotCheckpointEngine: checkpoint reconcile stopped before more ' +
            'than ' + RECONCILE_INVALIDATION_LIMIT + ' invalidations in one pass');
        return;
    }
    const invalidated = await engine.db.invalidateSnapshotCheckpoint(
        'BTC', engine.network, blockIndex, stored.block_hash);
    if (!invalidated) return;
    context.invalidatedCount += 1;
    // The snapshot for this block sits at or above blockIndex; rescan from there.
    lowerDueScanFloor(engine, blockIndex);
    engine.reconcileMismatches.delete(mismatchKey);
    engine.reconcileFenceMismatches.delete(mismatchKey);
    engine.signedRecord.forget(engine.network, blockIndex);
    logger.warn('SnapshotCheckpointEngine: invalidated reorged BTC/' +
        engine.network + '/' + blockIndex + ' snapshot checkpoint');
}

async function reconcileStoredMismatch(engine, stored, canonical, blockIndex, context) {
    const mismatchKey = engine.network + '|' + blockIndex;
    if (!stored || checkpointPayloadMatches(stored, canonical)) {
        engine.reconcileMismatches.delete(mismatchKey);
        return;
    }
    const fingerprint = mismatchFingerprint(stored, canonical);
    const previous = engine.reconcileMismatches.get(mismatchKey);
    if (!previous || previous.fingerprint !== fingerprint) {
        engine.reconcileMismatches.set(mismatchKey, {
            fingerprint,
            observedAt: context.observedAt,
            network: engine.network,
            blockIndex,
        });
        return;
    }
    if (context.observedAt - previous.observedAt < engine.pollMs) return;
    await invalidateStoredMismatch(engine, stored, blockIndex, context, mismatchKey);
}

async function reconcileTarget(engine, stored, blockIndex, context) {
    const block = await engine.indexerCall('getblockhashes', {
        block_index: blockIndex,
    });
    const canonical = snapshotCheckpointFromBlockHashes(
        engine.network, block, blockIndex);
    if (!canonical) throw new Error('canonical checkpoint unavailable');
    context.consecutiveFailures = 0;
    reconcileSignedFence(engine, canonical, blockIndex, context);
    await reconcileStoredMismatch(engine, stored, canonical, blockIndex, context);
}

module.exports = {
    RECONCILE_FAILURE_LIMIT,
    RECONCILE_INVALIDATION_LIMIT,
    RECONCILE_PAGE_SIZE,
    RECONCILE_RPC_LIMIT,
    RECONCILE_WINDOW,
    captureReconcileChainIdentity,
    learnReconcileChainIdentity,
    reconcileChainIdentity,
    reconcileStoredCheckpoints,
    reconcileCheckpointHeight,
    reconcileTargets,
    reconcileTarget,
};
