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
 * ANCHOR publisher - construction options
 *
 * Every knob, counter, queue and timer handle a publisher holds, grouped by what
 * it governs. The derivations that pin the sizing and timing magnitudes stay
 * beside the values they explain.
 *
 ********************************************************************/

'use strict';

const path = require('path');
const EncoderClient = require('../../peers/encoder_client.js');
const SpendGuard = require('../../lib/spend_guard.js');
const { resolveCheckpointCadence,
        resolveAnchorElectionToleranceBlocks } = require('../checkpoint_cadence.js');
const { DEFAULT_ANCHOR_ROUND_TIMEOUT_MS } = require('../../constants.js');
const { positiveIntConfig } = require('../../lib/config_int.js');
const hubConfig = require('../../config');

module.exports = {

    initPublishCadence(cfg){
        // Election tolerance is fleet-uniform off regtest; the other cadence values are operator knobs.
        // chunkMaxBytes must stay below the 8192-byte action ceiling and fall as quorum tails grow: 5+5 needs <= ~5860, 7+7 <= ~5080.
        // batchSize is only a latency trigger; maxBatch is the per-cycle SQL and DOGE-spend bound.
        this.enabled       = String(hubConfig.ANCHOR_ENABLED || cfg.ANCHOR_ENABLED || 'true') !== 'false';
        this.intervalMs    = parseInt(hubConfig.ANCHOR_INTERVAL_MS      || cfg.ANCHOR_INTERVAL_MS      || '86400000'); // daily
        this.batchSize     = parseInt(hubConfig.ANCHOR_MATCH_BATCH_SIZE || cfg.ANCHOR_MATCH_BATCH_SIZE || '200');
        this.maxBatch      = parseInt(hubConfig.ANCHOR_MAX_BATCH        || cfg.ANCHOR_MAX_BATCH        || '1000');
        this.chunkMaxBytes = parseInt(hubConfig.ANCHOR_CHUNK_MAX_BYTES  || cfg.ANCHOR_CHUNK_MAX_BYTES  || '6000');
        // Resolve the round timeout exactly as the admission watermark does (a 0, negative or
        // garbage value would fire every attest/archive round timer at once and stall anchoring).
        this.roundTimeoutMs = positiveIntConfig(hubConfig.ANCHOR_ROUND_TIMEOUT_MS || cfg.ANCHOR_ROUND_TIMEOUT_MS,
            DEFAULT_ANCHOR_ROUND_TIMEOUT_MS, 'ANCHOR_ROUND_TIMEOUT_MS');
        this.chunkRetryDelayMs = parseInt(hubConfig.ANCHOR_CHUNK_RETRY_MS || cfg.ANCHOR_CHUNK_RETRY_MS || '2500');
    },

    initRetryWindows(cfg){
        // Obey encoder 429 Retry-After values instead of using the transient retry delay.
        // Cap both each wait and the waits per broadcast, then defer the anchor to a later flush.
        this.rateLimitMaxWaitMs = parseInt(hubConfig.ANCHOR_RATELIMIT_MAX_WAIT_MS || cfg.ANCHOR_RATELIMIT_MAX_WAIT_MS || '60000');
        this.rateLimitMaxWaits  = parseInt(hubConfig.ANCHOR_RATELIMIT_MAX_WAITS   || cfg.ANCHOR_RATELIMIT_MAX_WAITS   || '3');
        // Ambiguous-send existence poll: how long to wait for a maybe-
        // accepted anchor to reach the indexer's mined view before deferring.
        this.ambiguousPollAttempts = parseInt(hubConfig.ANCHOR_AMBIGUOUS_POLL_ATTEMPTS || cfg.ANCHOR_AMBIGUOUS_POLL_ATTEMPTS || '3');
        this.ambiguousPollDelayMs  = parseInt(hubConfig.ANCHOR_AMBIGUOUS_POLL_MS       || cfg.ANCHOR_AMBIGUOUS_POLL_MS       || '5000');
        // Append-only record of a send a signer hook failed after funding, with the
        // signed reveal an operator rebroadcasts (send_failure.js). An unset or empty
        // ANCHOR_DEADLETTER_PATH falls through to the default, so a record is always written.
        const dataDir = hubConfig.HUB_DATA_DIR || cfg.HUB_DATA_DIR || path.resolve(__dirname, '../../../data');
        this.anchorDeadLetterPath = hubConfig.ANCHOR_DEADLETTER_PATH || cfg.ANCHOR_DEADLETTER_PATH ||
                                    path.join(dataDir, 'anchor-publish.deadletter.jsonl');
    },

    initFailoverLadder(cfg){
        // Fleet-uniform positive tolerance ages the oldest pending cargo or first eligible checkpoint in BTC blocks.
        // Preserve round timeout + DOGE burial << tolerance << publish interval: below ~6 blocks risks duplicate spends; above ~144 blocks stalls a cycle.
        // Its peer-claim bound is anti-spam only; DB byte-match secures signing, and followers recompute unlocks from shared archive bodies.
        this.electionToleranceBlocks = resolveAnchorElectionToleranceBlocks(cfg, this.network);
        // Backups need a wake because ranks are reevaluated only in flush().
        // Preserve round timeout << rank wake << ladder step so wakes neither interrupt leaders nor delay an unlocked backup by a full step.
        // Wake flushes must remain failover-only and skip led elections, preserving rank-0 interval and size cadence.
        this.rankWakeMs = parseInt(hubConfig.ANCHOR_RANK_WAKE_MS || cfg.ANCHOR_RANK_WAKE_MS || '900000');  // 15 min
    },

    initStartupFlush(cfg){
        // Run one delayed normal flush after startup so frequent restarts cannot suppress leader work.
        // Anchored rows and the leading BUNDLE_DONE drain keep restarts idempotent; delay lets fail-closed signer, BTC tip, and DOGE balance settle.
        // Zero disables startup flush; invalid or negative values use the default.
        this.startupFlushMs = parseInt(hubConfig.ANCHOR_STARTUP_FLUSH_MS || cfg.ANCHOR_STARTUP_FLUSH_MS, 10);
        if(!Number.isFinite(this.startupFlushMs) || this.startupFlushMs < 0) this.startupFlushMs = 60000;
        // Spread flush timers started together across one rank-wake period by default.
        // Keep regtest deterministic unless an explicit spread is supplied; zero disables it.
        const configuredSpread = hubConfig.ANCHOR_FLUSH_PHASE_SPREAD_MS !== undefined
            ? hubConfig.ANCHOR_FLUSH_PHASE_SPREAD_MS : cfg.ANCHOR_FLUSH_PHASE_SPREAD_MS;
        const defaultSpread = this.network === 'regtest' ? 0 : this.rankWakeMs;
        this.flushPhaseSpreadMs = configuredSpread === undefined || configuredSpread === null || configuredSpread === ''
            ? defaultSpread : parseInt(configuredSpread, 10);
        if(!Number.isFinite(this.flushPhaseSpreadMs) || this.flushPhaseSpreadMs < 0)
            this.flushPhaseSpreadMs = defaultSpread;
        this.flushPhaseOffsetMs = null;
        this.randomSource = Math.random;
        this._startupTimer = null;
        this.intervalPhaseTimer = null;
        this.rankWakePhaseTimer = null;
    },

    initConfirmedInputPolicy(cfg){
        // Anchors require confirmed inputs so a stuck parent cannot strand every later anchor through unconfirmed change.
        // The operator escape hatch supports mine-on-demand networks; package uplift remains a fallback where ancestor scoring exists.
        // Archive chunks are the sole designed exception because they intentionally descend from their head.
        this.allowUnconfirmedInputs =
            String(hubConfig.ANCHOR_PUBLISH_ALLOW_UNCONFIRMED_INPUTS ||
                   cfg.ANCHOR_PUBLISH_ALLOW_UNCONFIRMED_INPUTS || 'false') === 'true';
        // A confirmed-input deferral makes the next rank wake run one normal flush, allowing led work to retry within one wake period.
        // Normal flushes clear the flag; only another deferral resets it, returning later wakes to failover-only mode.
        this._leaderRetryDue = false;
        this.noConfirmedUtxoDeferrals = 0;
        this.lastNoConfirmedUtxoAt    = null;
        // Bundles held back because the publisher-attestation round did not reach quorum.
        // Climbing while the federation is whole means peers are not co-signing; climbing
        // during a rolling deploy is expected and stops when the roll finishes.
        this.unattestedDeferrals      = 0;
        this.lastUnattestedDeferralAt = null;
        this.lastUtxoReserve          = null;   // { total, confirmed, unconfirmed, known, at }
    },

    initSpendGuards(cfg){
        // Watch only this hub's checkpoint, archive-head, and chunk broadcasts so stuck change cannot masquerade as healthy publishing.
        // The watchdog is in-memory and fail-soft; it must never rebroadcast or fee-bump.
        this._pendingConfirmations   = new Map();   // txid -> { txid, kind, ref, sentAt }
        this.pendingConfirmationsMax = 200;
        this.confirmCheckIntervalMs  = parseInt(hubConfig.ANCHOR_CONFIRM_CHECK_MS || cfg.ANCHOR_CONFIRM_CHECK_MS, 10);
        if(!Number.isFinite(this.confirmCheckIntervalMs) || this.confirmCheckIntervalMs < 0) this.confirmCheckIntervalMs = 300000;   // 5 min
        this.confirmStaleMs = parseInt(hubConfig.ANCHOR_CONFIRM_STALE_MS || cfg.ANCHOR_CONFIRM_STALE_MS, 10);
        if(!Number.isFinite(this.confirmStaleMs) || this.confirmStaleMs < 0) this.confirmStaleMs = 1800000;   // 30 min
        this._confirmTimer            = null;
        this._confirmChecking         = false;
        this.confirmedPublishes       = 0;
        this.confirmationCheckFailures = 0;
        this.lastConfirmationCheckAt  = null;
        this.lowBalanceThreshold = parseFloat(hubConfig.DOGE_LOW_BALANCE_THRESHOLD || cfg.DOGE_LOW_BALANCE_THRESHOLD || '10');
        // The default-on shared SpendGuard enforces count and $2000-capped USD window limits plus a runtime capability pause.
        // Its balance floor must mirror lowBalanceThreshold.
        this.spendGuard = new SpendGuard('ANCHOR', cfg, 'StateAnchorPublisher');
        this.spendGuard.minBalance = this.lowBalanceThreshold;
    },

    initCheckpointCadence(cfg){
        // Anchor every Nth checkpoint by ordinal, not raw snapshot seq, or shared factors with the interval can make eligibility constant.
        // Cadence inputs are fleet-uniform outside regtest because checkpoint_seq eligibility is consensus data; N=1 remains a no-op.
        // Late rounds can skip ordinal residues, so N>1 has no fixed maximum delay.
        const checkpointCadence = resolveCheckpointCadence(cfg, this.network);
        this.anchorEveryNCheckpoints = checkpointCadence.anchorEveryNCheckpoints;
        // The engine's own cadence step (StateCheckpointEngine.js), resolved through the
        // one shared function it also calls so the two cannot drift. Always positive: a
        // zero divisor makes the SQL MOD NULL, which would silently select nothing.
        this.checkpointIntervalBlocks = checkpointCadence.checkpointIntervalBlocks;
    },

    initAnchorStampSweep(cfg){
        this.anchorStampReorgDepth = positiveIntConfig(
            hubConfig.REORG_MAX_DEPTH || cfg.REORG_MAX_DEPTH, 2000, 'REORG_MAX_DEPTH');
    },

    initDogePipeline(cfg){
        this.dogeAddress   = hubConfig.DOGE_ADDRESS    || cfg.DOGE_ADDRESS    || '';
        this.dogePubkeyHex = hubConfig.DOGE_PUBKEY_HEX || cfg.DOGE_PUBKEY_HEX || '';
        let encoderUrl = hubConfig.DOGE_ENCODER_URL || cfg.DOGE_ENCODER_URL || '';
        let encoderKey = hubConfig.DOGE_ENCODER_API_KEY || cfg.DOGE_ENCODER_API_KEY || '';
        this.encoder   = encoderUrl ? new EncoderClient(encoderUrl, encoderKey) : null;

        // Pluggable hooks; unset -> borrow the price publisher's DOGE signer.
        this.broadcastFn  = null;
        this.walletSignFn = null;
        this.getBalanceFn = null;
    }

};
