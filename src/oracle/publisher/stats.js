/*********************************************************************
 *
 * Copyright © 2025–2026 Dankest, LLC
 * Based on XChain Platform by Dankest, LLC – https://dankest.llc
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
 * XChain Hub - Oracle Publisher: the publish rail's health snapshot
 *
 * What getoraclepublisherstatus reports. Every field is a cheap in-memory read
 * except queueDepth, which touches the durable queue file.
 *
 ********************************************************************/

'use strict';

const { worstCaseSnapshotAgeMs } = require('../price_batch_cadence.js');

// The round the window plan is read at: the oracle's current round, else the last
// one the publisher ranked on, else null. A function and not a method so a caller
// that borrows only windowRoundsInForce keeps working.
function currentRoundOf(publisher) {
    let round = null;
    try {
        let oracle = publisher.hub && typeof publisher.hub.getOracle === 'function'
            ? publisher.hub.getOracle() : (publisher.hub && publisher.hub.oracle);
        if (oracle && typeof oracle.getCurrentRound === 'function') {
            round = Number(oracle.getCurrentRound());
        } else if (oracle) {
            round = Number(oracle.currentRound);
        }
    } catch (e) { round = null; }
    if (!Number.isFinite(round) && publisher._lastRankState) {
        round = Number(publisher._lastRankState.round);
    }
    return round;
}

module.exports = {

    // Snapshot of the publish rail's health for operator diagnostics. Intended to
    // be surfaced through a JSON-RPC status method (e.g. getoraclepublisherstatus)
    // alongside the sibling publishers' getStats accessors. All fields are cheap,
    // in-memory reads; queueDepth touches the durable queue file and is null when
    // that file cannot be read (a missing file is an empty queue, depth 0).
    getStats() {
        let queueDepth = null;
        try {
            const state = this.readQueueState();
            queueDepth = state ? state.entries.length : null;
        } catch (e) { queueDepth = null; }
        let oldestUnconfirmed = this.oldestUnconfirmedPublish();
        // Assembled in the order the fields were always emitted, because this object is
        // a status RPC's payload: each helper below contributes its own block and the
        // reads inside them (the signer's stats, the pending-window walk) therefore
        // still happen in the order they did.
        return Object.assign({
            queueDepth:          queueDepth,
            published:           this.publishedCount,
            abandoned:           this.abandonedCount,
            corruptQueueLines:   this.corruptQueueLines,
            bufferUnread:        this._bufferUnread === true,
            corruptBufferLines:  this.corruptBufferLines,
            oversizedDrops:      this.oversizedDrops,
            quarantined:         this._quarantinedRounds.size,
            // Marker-table retention: the configured window plus the lifetime prune
            // count, so an operator can tell a bounded table from one whose sweep has
            // been failing (pruned stuck at 0 while rounds keep publishing).
            publishedRoundsRetentionRounds: this.publishedRoundsRetentionRounds,
            publishedRoundsPruned:          this.publishedRoundsPruned,
            lastPublishedRound:  this.lastPublishedRound,
            lastPublishedTxid:   this.lastPublishedTxid,
            lastObservedBalance: this.lastObservedBalance
        }, this.landingStats(oldestUnconfirmed), this.takeoverStats(),
           this.rotationStats(), this.batchRailStats(), this.cadenceStats());
    },

    // Landing, not sending: whether what this hub broadcast reached a block, and what
    // the address holds at depth.
    landingStats(oldestUnconfirmed) {
        return {
            // Landing, not sending. lastPublishedTxid above answers only "what did we
            // broadcast last": these answer whether it reached a block. A non-zero
            // unconfirmedPublishes with an oldestUnconfirmedAgeMs in the hours is a
            // wedged publisher, whatever the rest of this snapshot reports.
            unconfirmedPublishes:    this._pendingConfirmations.size,
            oldestUnconfirmedTxid:   oldestUnconfirmed ? oldestUnconfirmed.txid  : null,
            oldestUnconfirmedRound:  oldestUnconfirmed ? oldestUnconfirmed.round : null,
            oldestUnconfirmedAgeMs:  oldestUnconfirmed ? oldestUnconfirmed.ageMs : null,
            confirmedPublishes:      this.confirmedPublishes,
            confirmationCheckIntervalMs: this.confirmCheckIntervalMs,
            confirmationCheckFailures:   this.confirmationCheckFailures,
            lastConfirmationCheckAt:     this.lastConfirmationCheckAt,
            // Confirmed-UTXO reserve as last read. confirmedUtxos at 0 while
            // unconfirmedUtxos is non-zero is the condition that defers a pass, and
            // noConfirmedUtxoDeferrals counts how often it has.
            confirmedUtxos:          this.lastUtxoReserve ? this.lastUtxoReserve.confirmed   : null,
            unconfirmedUtxos:        this.lastUtxoReserve ? this.lastUtxoReserve.unconfirmed : null,
            noConfirmedUtxoDeferrals: this.noConfirmedUtxoDeferrals,
            lastNoConfirmedUtxoAt:    this.lastNoConfirmedUtxoAt,
            deadLetterPath:      this.deadLetterPath,
            enabled:             this.enabled
        };
    },

    // The takeover rail: armed only when a failover window is configured AND this hub
    // has proof it would see a leader's batch land.
    takeoverStats() {
        return {
            // Takeover rail: armed only when a failover window is configured AND this
            // hub has proof it would see a leader's batch land. takeoverAttempts
            // climbing while takeoverPublished stays flat means windows are being
            // re-assembled but not reaching chain.
            takeoverFailoverWindowBlocks: this.failoverWindowBlocks,
            takeoverArmed:                this.failoverWindowBlocks > 0 && this._observationProven,
            takeoverPending:              this._takeoverTimers.size,
            takeoverAttempts:             this.takeoverAttempts,
            takeoverPublished:            this.takeoverPublished,
            // takeoverDeferred climbing means armed followers are correctly
            // holding off a window whose leader may have a tx in flight; a value that
            // climbs without takeoverPublished ever moving means leaders are broadcasting
            // batches that never mine, which is a fee/mempool problem, not a hub one.
            takeoverDeferred:             this.takeoverDeferred,
            takeoverDeferralCapped:       this.takeoverDeferralCapped,
            // Nonzero means a leader went silent and this hub declined to cover it on a deaf
            // feed (takeoverArmed alone cannot tell that from failover never being needed).
            takeoverDeclinedUnproven:     this.takeoverDeclinedUnproven,
            // Nonzero means this hub's own DB blocked a takeover, which would otherwise read as
            // "the leader landed"; the window is re-armed a bounded number of times.
            takeoverDeclinedReadError:    this.takeoverDeclinedReadError,
            // Windows this hub stopped covering because the DB stayed unreadable through
            // every retry; each stays unpublished here until a restart.
            takeoverReadRetryExhausted:   this.takeoverReadRetryExhausted,
            // Takeovers past the election that never reached enqueueWindowWires. An oldest
            // window that stays put across polls is a takeover wedged before the queue.
            takeoverUnlandedWindows:      this._takeoverUnlanded.size,
            takeoverOldestUnlandedWindow: this.oldestUnlandedTakeoverWindow(),
            takeoverAmbiguousCooldownMs:  this.takeoverAmbiguousCooldownMs,
            takeoverAmbiguousMaxDeferMs:  this.takeoverAmbiguousMaxDeferMs
        };
    },

    // The leader-rotation view, and why this hub is not publishing as a NAMED state
    // rather than an absence.
    rotationStats() {
        return {
            // Leader-rotation view (item 3218): last finalized round's rank state
            // plus lifetime leader/follower-window counts, so a monitor can tell a
            // healthy-but-never-leader hub from a genuinely idle one and spot a dark
            // peer publisher (this hub's follower count climbs while its leader
            // rounds never land on-chain elsewhere).
            // Why this hub is not publishing, as a NAMED state rather than an absence.
            // Every field below reads null both for a hub whose publisher set will not
            // resolve (a wedge) and for a hub that is simply not in that set (nothing
            // wrong at all), because the rank state they come from is written only after
            // the membership test passes. These two answer the question those cannot:
            //
            //   in_set         this hub was in the publisher set at the last window it
            //                  elected on, so a backlog here is a real stall
            //   not_in_set     the set resolved and this hub was not in it; a backlog is
            //                  expected and must not degrade anything
            //   set_unresolved the set itself would not resolve, so membership is
            //                  unknowable right now (fail-closed, logged separately)
            //   unknown        no election has run yet in this process, which is what a
            //                  freshly restarted hub honestly reports until the first
            //                  window closes
            //
            // set_unresolved is read off the dark-snapshot flag the resolver already
            // maintains, so it costs no state of its own and it outranks the remembered
            // role: while the snapshot is dark, the last successful election is history,
            // not the current answer.
            publisherRole:       this._snapshotDark ? 'set_unresolved' : (this._publisherRole || 'unknown'),
            // Has this hub EVER published, in a form a consumer can gate on without
            // reading a round number. Both terms are durable across a restart:
            // lastPublishedRound is hydrated from the marker table at startup, and the
            // confirmed marker below is the intent-excluded evidence behind it.
            everPublished:       (Number.isFinite(Number(this.lastPublishedRound)) && Number(this.lastPublishedRound) > 0)
                                 || this._durableEverPublishedRound !== null,
            myRank:              this._lastRankState ? this._lastRankState.myRank : null,
            leaderRank:          this._lastRankState ? this._lastRankState.leaderRank : null,
            isLeader:            this._lastRankState ? this._lastRankState.isLeader : null,
            publisherCount:      this._lastRankState ? this._lastRankState.publisherCount : null,
            lastRankRound:       this._lastRankState ? this._lastRankState.round : null,
            leaderRounds:        this._leaderRounds,
            followerRounds:      this._followerRounds
        };
    },

    // The PRICE batch rail: what published, what is still waiting, and whether the
    // backlog is draining.
    batchRailStats() {
        let windowRounds = this.windowRoundsInForce();
        this.refreshInForceMaxPriceAge();
        return {
            // PRICE batch rail (spec section 7). batchUnpublishableCount is the
            // machine-checkable half of the loud ceiling: a non-zero value means a
            // single round plus its signature set no longer fits any wire form, which
            // no split can rescue.
            batchWindowsPublished:   this.batchWindowsPublished,
            lastPublishedWindow:     this.lastPublishedWindow,
            batchSplitCount:         this.batchSplitCount,
            batchUnpublishableCount: this.batchUnpublishableCount,
            // Surfaced from the signing round, so one status call answers "is the rail
            // stalled because nobody will co-sign?" without a second accessor.
            batchSignTimeouts:       this.batchSignTimeouts(),
            batchBufferDepth:        this._buffer.size,
            batchBufferPath:         this.bufferPath,
            batchWindowRounds:       windowRounds,
            hourlyWindowFirstRound:  this.hourlyWindowFirstRound,
            oracleHourlyWindowRounds: this.oracleHourlyWindowRounds,
            // The stuck-backlog reading. A closed window still buffered and
            // not yet assembled in this process is a window that attempted and produced
            // no wire; a count that does not fall across sweeps is a federation that
            // cannot agree on content, which no other field here shows.
            batchWindowsAwaitingRetry: this.pendingCatchupWindows().length,
            batchCatchupSweeps:        this.batchCatchupSweeps,
            // Drain observability. batchWindowsAwaitingRetry alone cannot tell a rail
            // that is walking its backlog from one pinned on the same four windows:
            // batchCatchupCursor moves on every sweep that spends a slot, and
            // batchCatchupRetiredWindows counts every retirement to the slow retry lane;
            // batchCatchupRetiredPending is how many still wait there unpublished, and a
            // value that never falls is history the federation will not co-sign.
            batchCatchupCursor:         this._catchupCursor,
            batchCatchupRetiredWindows: this.batchCatchupRetiredWindows,
            batchCatchupRetiredPending:   this._retiredWindows.size,
            batchCatchupRetiredRecovered: this.batchCatchupRetiredRecovered,
            batchCatchupBacklogIntervalMs: this.batchCatchupBacklogIntervalMs,
            queueRetryIntervalMs:          this.queueRetryIntervalMs,
            // Landed-batch pruning. bufferedWindowsPending climbing while
            // both pruned counters stay flat is a hub that hears no batch pushes AND
            // cannot reach its landing-chain indexer; chainReconcileFailures says which.
            landedBatchPrunedRounds:   this.landedBatchPrunedRounds,
            chainReconcileRuns:        this.chainReconcileRuns,
            chainReconcilePrunedRounds: this.chainReconcilePrunedRounds,
            chainReconcileFailures:    this.chainReconcileFailures,
            bufferedWindowsPending:    this.pendingCatchupWindows().length,
            batchCatchupIntervalMs:    this.batchCatchupIntervalMs
        };
    },

    // The cadence contract with the fee gate, in one place, plus the spend guard.
    cadenceStats() {
        let windowRounds = this.windowRoundsInForce();
        this.refreshInForceMaxPriceAge();
        let inForce = Number.isFinite(this._inForceMaxPriceAgeSeconds) ? this._inForceMaxPriceAgeSeconds : null;
        return {
            // The cadence contract with the fee gate, in one place.
            // batchWorstCaseSnapshotAgeSeconds ABOVE oracleMaxPriceAgeSeconds means
            // native-coin fees go unpriceable between batches, which is invisible in
            // every other field here: the rail reports perfect health while it happens.
            batchWindowRoundsCeiling:         this.cadenceBoundsInForce().ceiling,
            batchCadenceSeconds:              Math.round((windowRounds * this.roundIntervalMs) / 1000),
            batchWorstCaseSnapshotAgeSeconds: (() => {
                let ms = worstCaseSnapshotAgeMs(windowRounds, {
                    roundIntervalMs:  this.roundIntervalMs,
                    graceMs:          this.batchGraceMs,
                    landingReserveMs: this.batchLandingReserveMs });
                return ms === null ? null : Math.round(ms / 1000);
            })(),
            // The bound getprice enforces right now (tip-aware). Refreshed in the
            // background by each snapshot, so it reads null until the first refresh
            // lands or when the hub cannot answer.
            oracleInForceMaxPriceAgeSeconds: inForce,
            // Follows the in-force bound once it is known and falls back to the pinned
            // pre-hourly bound only until then, so the first poll after a restart is the
            // one reading that can still show the legacy figure.
            oracleMaxPriceAgeSeconds: inForce !== null ? inForce
                : (this.oracleMaxPriceAgeMs === null ? null : Math.round(this.oracleMaxPriceAgeMs / 1000)),
            oracleHourlyMaxPriceAgeSeconds: this.oracleHourlyMaxPriceAgeMs === null
                ? null : Math.round(this.oracleHourlyMaxPriceAgeMs / 1000),
            spendGuard:          this.spendGuard.stats()
        };
    },

    refreshInForceMaxPriceAge() {
        let hub = this.hub;
        if (!hub || typeof hub.oracleMaxAgeSecondsInForce !== 'function' || this._inForceRefreshing) return;
        this._inForceRefreshing = true;
        Promise.resolve().then(() => hub.oracleMaxAgeSecondsInForce())
            .then((seconds) => {
                this._inForceMaxPriceAgeSeconds = seconds != null && Number(seconds) > 0 ? Number(seconds) : null;
            })
            .catch(() => { this._inForceMaxPriceAgeSeconds = null; })
            .then(() => { this._inForceRefreshing = false; });
    },

    // The ceiling and staleness bound the window in force was sized against. The
    // large window is clamped to its own, looser bound, so reading the small-window
    // pair against it would report an overrun on a correctly sized rail.
    cadenceBoundsInForce() {
        let plan = this.windowPlan;
        let round = currentRoundOf(this);
        let large = Number.isFinite(round) && plan && typeof plan.largeAt === 'function' && plan.largeAt(round);
        if (large && Number.isFinite(this.oracleHourlyMaxPriceAgeMs) &&
            this.oracleHourlyWindowRoundsCeiling !== undefined) {
            return { ceiling: this.oracleHourlyWindowRoundsCeiling, maxPriceAgeMs: this.oracleHourlyMaxPriceAgeMs };
        }
        return { ceiling: this.batchWindowRoundsCeiling, maxPriceAgeMs: this.oracleMaxPriceAgeMs };
    },

    windowRoundsInForce() {
        let round = currentRoundOf(this);
        return Number.isFinite(round) ? this.windowPlan.sizeAt(round) : this.batchWindowRounds;
    },

    // The signer's own timeout counter, read without constructing a signer: getStats is
    // a cheap diagnostic and must not start a P2P handler as a side effect.
    batchSignTimeouts() {
        let signer = (this.hub && this.hub.oracleBatchSigner) || this._ownedBatchSigner;
        if (!signer || typeof signer.getStats !== 'function') return 0;
        try {
            let s = signer.getStats();
            return (s && Number.isFinite(Number(s.batchSignTimeouts))) ? Number(s.batchSignTimeouts) : 0;
        } catch (e) {
            return 0;
        }
    },

};
