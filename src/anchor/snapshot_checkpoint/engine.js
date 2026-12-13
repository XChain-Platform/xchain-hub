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
const gateRegistry = require('../../consensus/gate_registry.js');
const { snapshotCheckpointCanonical } = require(
    '../../consensus/snapshot_checkpoint/canonical.js');
const { getLogger } = require('../../observability');
const { onCapabilitySnapshotWritten } = require('../../lib/capability_snapshot_write.js');
const { XSNP_SIGN_REQ, XSNP_SIGN, XSNP_FINALIZED } = require('./constants.js');
const checkpointDue = require('./checkpoint_due.js');
const peerFetch = require('./catchup/peer_fetch.js');
const { createSnapshotSignedRecord } = require('./signed_record.js');
const reconcile = require('./reconcile.js');
const snapshotRound = require('./round.js');
const snapshotStats = require('./stats.js');

const logger = getLogger();
const SNAPSHOT_CHECKPOINT_ACTIVATION =
    'anchor/snapshot_checkpoint/engine.SNAPSHOT_CHECKPOINT_ACTIVATION';
const REGTEST_FALLBACK_POLL_MS = 1000;
const HEX_64 = /^[0-9a-f]{64}$/i;

function payloadMatches(left, right) {
    if (!left || !right) return false;
    try {
        return snapshotCheckpointCanonical(left) === snapshotCheckpointCanonical(right);
    } catch (_) {
        return false;
    }
}

function distinctValidators(validators) {
    if (!Array.isArray(validators)) return [];
    const byPubkey = new Map();
    for (const validator of validators) {
        const pubkey = validator && typeof validator.pubkey === 'string'
            ? validator.pubkey.toLowerCase()
            : '';
        if (HEX_64.test(pubkey) && !byPubkey.has(pubkey)) {
            byPubkey.set(pubkey, Object.assign({}, validator, { pubkey }));
        }
    }
    const result = [...byPubkey.values()].sort((left, right) =>
        left.pubkey.localeCompare(right.pubkey));
    if (validators.truncated === true) result.truncated = true;
    // An unreadable set is not an empty one: the due scan passes only the second.
    if (validators.snapshotUnavailable === true) result.snapshotUnavailable = true;
    return result;
}

class SnapshotCheckpointEngine {

    constructor(stateCheckpoints) {
        this.source = stateCheckpoints;
        this.hub = stateCheckpoints && stateCheckpoints.hub;
        this.db = stateCheckpoints && (stateCheckpoints.db || this.hub && this.hub.db);
        this.identity = stateCheckpoints && (stateCheckpoints.identity ||
            this.hub && this.hub.getIdentity && this.hub.getIdentity());
        this.peerManager = stateCheckpoints && (stateCheckpoints.peerManager ||
            this.hub && this.hub.getPeerManager && this.hub.getPeerManager());
        this.network = stateCheckpoints && (stateCheckpoints.network ||
            this.hub && this.hub.network);
        const config = this.hub && this.hub.p2pConfig || {};
        this.confirmations = numberOption(
            stateCheckpoints && stateCheckpoints.confirmations,
            config.CHECKPOINT_CONFIRMATIONS, 6, true);
        this.pollMs = numberOption(
            stateCheckpoints && stateCheckpoints.pollMs,
            config.CHECKPOINT_POLL_MS, 60000, false);
        this.roundTimeoutMs = numberOption(
            stateCheckpoints && stateCheckpoints.roundTimeoutMs,
            config.CHECKPOINT_ROUND_TIMEOUT_MS, 60000, false);
        this.signedRecord = createSnapshotSignedRecord();
        this.ticking = false;
        this.tickRequested = false;
        this.pollTimer = null;
        this.fallbackTimer = null;
        this.dueScanFloor = null;
        this.dueScanFloorChainId = null;
        this.stopWrittenListener = null;
        this.skipLogKeys = new Map();
        this.reconcileMismatches = new Map();
        this.reconcileFenceMismatches = new Map();
        this.peerReconcileAt = new Map();
        snapshotStats.initialize(this);
        snapshotRound.initialize(this);
    }

    async start() {
        if (!this.source || !this.db) return;
        this._startedAt = Date.now();
        const peerListener = snapshotRound.start(this);
        if (peerListener) this.peerManager.on('message', peerListener);
        if (this.identity) {
            try {
                await this.learnReconcileChainIdentity();
                const invalidated = await this.reconcileStoredCheckpoints({ full: true });
                if (invalidated > 0) {
                    for (let i = 0; i < checkpointDue.DUE_LIMIT; i++) {
                        if (!await this.checkpointNextDue()) break;
                    }
                }
            } catch (error) {
                logger.warn(nodeUtil.format(
                    'SnapshotCheckpointEngine: startup reconcile deferred:',
                    error && error.message));
            }
        }
        this.pollTimer = setInterval(() => {
            this.tick().catch(error => logger.error(nodeUtil.format(
                'SnapshotCheckpointEngine: tick error:', error && error.message)));
        }, this.pollMs);
        if (this.pollTimer.unref) this.pollTimer.unref();
        // A capability set written to this hub's db is checkpointed as soon as it commits.
        // On the poll alone it would wait a full CHECKPOINT_POLL_MS, and the state
        // checkpoint engine that writes the oracle_publish set polls on the same interval
        // and was started just before this one, so this scan ran before each new set
        // existed and every set was checkpointed one poll late.
        if (!this.stopWrittenListener) {
            this.stopWrittenListener = onCapabilitySnapshotWritten(db => {
                if (db === this.db && this.gateHeight() !== gateRegistry.UNARMED) this.requestTick();
            });
        }
    }

    async stop() {
        if (this.stopWrittenListener) this.stopWrittenListener();
        this.stopWrittenListener = null;
        if (this.pollTimer) clearInterval(this.pollTimer);
        this.pollTimer = null;
        if (this.fallbackTimer) clearTimeout(this.fallbackTimer);
        this.fallbackTimer = null;
        snapshotRound.stop(this);
    }

    // The floor of the uncheckpointed-snapshot scan, resolved exactly as gateActive's
    // activeAt resolves it: the 'BTC:<network>' entry first, then the bare network.
    // A table armed only by its coin-scoped entry (the v0.25.0 testnet re-slide keeps
    // `testnet: UNARMED` beside 'BTC:testnet') would otherwise scan from UNARMED and
    // never checkpoint a snapshot, leaving every proof-gated mirror row held.
    gateHeight() {
        const table = gateRegistry.get(SNAPSHOT_CHECKPOINT_ACTIVATION);
        const coinKey = 'BTC:' + this.network;
        const height = !table ? undefined
            : Object.prototype.hasOwnProperty.call(table, coinKey) ? table[coinKey]
                : Object.prototype.hasOwnProperty.call(table, this.network) ? table[this.network]
                    : undefined;
        return Number.isSafeInteger(height) && height >= 0
            ? height
            : gateRegistry.UNARMED;
    }

    gateActive(snapshotBlock) {
        return gateRegistry.activeAt(
            SNAPSHOT_CHECKPOINT_ACTIVATION, this.network, 'BTC', snapshotBlock, 0);
    }

    async btcHeights() {
        if (this.source && typeof this.source.resolveSnapshotCheckpointHeights === 'function')
            return this.source.resolveSnapshotCheckpointHeights();
        if (this.hub && typeof this.hub.resolveBtcCheckpointHeights === 'function')
            return this.hub.resolveBtcCheckpointHeights();
        const height = this.source && typeof this.source.resolveSnapshotBlock === 'function'
            ? await this.source.resolveSnapshotBlock()
            : this.hub && typeof this.hub.resolveBtcLatestBlock === 'function'
                ? await this.hub.resolveBtcLatestBlock()
                : null;
        return height === null ? null : {
            committedHeight: height,
            chainHeight: height,
        };
    }

    async indexerCall(method, params) {
        if (!this.source || typeof this.source.indexerCall !== 'function') {
            throw new Error('BTC indexer unavailable');
        }
        return this.source.indexerCall('BTC', method, params);
    }

    async resolveValidators(snapshotBlock) {
        if (!this.source || typeof this.source.resolveCapabilityValidators !== 'function') return [];
        return distinctValidators(await this.source.resolveCapabilityValidators(
            'oracle_publish', snapshotBlock));
    }

    localPubkey() {
        const pubkey = this.identity && typeof this.identity.getPubkeyHex === 'function'
            ? this.identity.getPubkeyHex()
            : null;
        return typeof pubkey === 'string' ? pubkey.toLowerCase() : pubkey;
    }

    // A tick asked for outside the poll. One that arrives while a tick runs is kept and run
    // after it, since the running tick may have scanned before the new set was written.
    requestTick() {
        if (this.ticking) {
            this.tickRequested = true;
            return;
        }
        this.tick().catch(error => logger.error(nodeUtil.format(
            'SnapshotCheckpointEngine: tick error:', error && error.message)));
    }

    noteSkip(reason, fields = {}) {
        snapshotStats.recordSkip(this, reason);
        const snapshotBlock = Number.isSafeInteger(fields.snapshotBlock)
            ? fields.snapshotBlock
            : 'unknown';
        const blockIndex = Number.isSafeInteger(fields.blockIndex)
            ? fields.blockIndex
            : 'unknown';
        const sender = typeof fields.sender === 'string' && fields.sender.length > 0
            ? fields.sender.toLowerCase()
            : 'local';
        const key = [reason, snapshotBlock, blockIndex, sender].join('|');
        if (this.skipLogKeys.has(key)) return false;
        this.skipLogKeys.set(key, true);
        while (this.skipLogKeys.size > 512)
            this.skipLogKeys.delete(this.skipLogKeys.keys().next().value);

        let detail = '';
        if (Number.isSafeInteger(fields.rank)) detail += ', rank ' + fields.rank;
        if (Number.isSafeInteger(fields.waitBlocks))
            detail += ', waits ' + fields.waitBlocks + ' more BTC block' +
                (fields.waitBlocks === 1 ? '' : 's');
        logger.info('SnapshotCheckpointEngine: skipped BTC/' + this.network + '/' +
            blockIndex + ' snapshot ' + snapshotBlock + ': ' + reason + detail +
            (sender === 'local' ? '' : ', sender ' + sender));
        return true;
    }

    // Fast regtest rails can cross the fallback threshold before the ordinary poll or
    // the next capability-snapshot write. Re-read while work is waiting; the block-based
    // decision above remains the authority and production networks keep their normal poll.
    scheduleFallbackTick() {
        if (this.fallbackTimer || !this.pollTimer) return;
        const delay = this.network === 'regtest'
            ? Math.min(this.pollMs, REGTEST_FALLBACK_POLL_MS)
            : this.pollMs;
        this.fallbackTimer = setTimeout(() => {
            this.fallbackTimer = null;
            this.requestTick();
        }, delay);
        if (this.fallbackTimer.unref) this.fallbackTimer.unref();
    }

    // Checkpoints every due snapshot this hub can finish alone, oldest first, up to
    // DUE_LIMIT, and stops at the first that needs a round, belongs to another leader or
    // is refused. One per tick could never clear a backlog: the hub writes a new set each
    // cadence interval, so a single missed poll left every later set one poll late.
    async tick() {
        if (this.ticking || !this.identity || !this.db) return;
        this.ticking = true;
        try {
            // Before the scan: the scan only lists sets stamped with the stored chain id.
            await this.learnReconcileChainIdentity();
            try {
                await this.reconcileStoredCheckpoints();
            } catch (error) {
                logger.warn(nodeUtil.format(
                    'SnapshotCheckpointEngine: tick reconcile deferred:',
                    error && error.message));
            }
            for (let i = 0; i < checkpointDue.DUE_LIMIT; i++) {
                if (!await this.checkpointNextDue()) break;
            }
            await this.catchUpMissedCheckpoints();
            this._lastTickOkAt = Date.now();
        } catch (error) {
            this._tickFailures += 1;
            throw error;
        } finally {
            this.ticking = false;
            if (this.tickRequested) {
                this.tickRequested = false;
                this.requestTick();
            }
        }
    }

    async captureReconcileChainIdentity() {
        return reconcile.captureReconcileChainIdentity(this);
    }

    async learnReconcileChainIdentity() {
        return reconcile.learnReconcileChainIdentity(this);
    }

    async reconcileChainIdentity() {
        return reconcile.reconcileChainIdentity(this);
    }

    async reconcileStoredCheckpoints(options = {}) {
        return reconcile.reconcileStoredCheckpoints(this, options);
    }

    async reconcileCheckpointHeight(blockIndex) {
        return reconcile.reconcileCheckpointHeight(this, blockIndex);
    }

    async reconcileTargets(targets, context) {
        return reconcile.reconcileTargets(this, targets, context);
    }

    async reconcileTarget(stored, blockIndex, context) {
        return reconcile.reconcileTarget(this, stored, blockIndex, context);
    }

    // One due snapshot: true only when this hub alone stored a new checkpoint for it.
    async checkpointNextDue() {
        return checkpointDue.checkpointNextDue(this);
    }

    // Fetch from signer-set peers the checkpoints whose finalize broadcast this hub missed;
    // a failed pass waits for the next tick and never fails this one.
    async catchUpMissedCheckpoints() {
        return peerFetch.catchUpMissedCheckpoints(this).catch(error => logger.warn(nodeUtil.format(
            'SnapshotCheckpointEngine: checkpoint catch-up deferred:', error && error.message)));
    }

    // Record why this hub does not lead a due snapshot and re-arm the wait when it must.
    declineLeadership(due, decision) {
        return checkpointDue.declineLeadership(this, due, decision);
    }

    async claimPayload(cp) {
        const key = [cp.chain, cp.network, cp.block_index].join('|');
        const stored = await this.db.getSnapshotCheckpoint(
            cp.chain, cp.network, cp.block_index);
        if (stored && !payloadMatches(stored, cp)) {
            logger.error('SnapshotCheckpointEngine: refusing a payload conflicting with storage for ' + key);
            return false;
        }
        if (this.signedRecord.claim(cp) !== true) {
            logger.error('SnapshotCheckpointEngine: refusing a second payload for ' + key);
            return false;
        }
        return true;
    }

    async persistSoleCheckpoint(cp, signature) {
        const inserted = await this.db.insertSnapshotCheckpoint(Object.assign({}, cp, {
            validator_signatures: JSON.stringify([signature]),
        }));
        if (inserted) return true;
        const stored = await this.db.getSnapshotCheckpoint(
            cp.chain, cp.network, cp.block_index);
        if (!payloadMatches(stored, cp)) {
            logger.error('SnapshotCheckpointEngine: concurrent checkpoint conflict at BTC/' +
                cp.network + '/' + cp.block_index);
        }
        return false;
    }

    async leadRound(cp, validators, snapshotBlock, signature) {
        return snapshotRound.lead(this, cp, validators, snapshotBlock, signature);
    }

    getStats() {
        return snapshotStats.getStats(this);
    }
}

function numberOption(primary, secondary, fallback, allowZero) {
    for (const value of [primary, secondary]) {
        const number = Number(value);
        if (Number.isSafeInteger(number) && (allowZero ? number >= 0 : number > 0))
            return number;
    }
    return fallback;
}

module.exports = Object.assign(SnapshotCheckpointEngine, {
    SnapshotCheckpointEngine,
    SNAPSHOT_CHECKPOINT_ACTIVATION,
    RECONCILE_FAILURE_LIMIT: reconcile.RECONCILE_FAILURE_LIMIT,
    RECONCILE_INVALIDATION_LIMIT: reconcile.RECONCILE_INVALIDATION_LIMIT,
    RECONCILE_PAGE_SIZE: reconcile.RECONCILE_PAGE_SIZE,
    RECONCILE_RPC_LIMIT: reconcile.RECONCILE_RPC_LIMIT,
    RECONCILE_WINDOW: reconcile.RECONCILE_WINDOW,
    XSNP_SIGN_REQ,
    XSNP_SIGN,
    XSNP_FINALIZED,
});
