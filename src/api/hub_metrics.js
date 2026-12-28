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
 * Service-specific Prometheus metrics for xchain-hub (item a98d6746).
 *
 * Lives outside src/observability/ on purpose: that directory is the canonical
 * copy vendored byte-identically into five sibling services, and the parity
 * check across those copies fails on drift, so a hub-only metric may
 * only use the shared module's public API from hub code. It is its own module
 * rather than inline in api.js because api.js self-starts on require, so
 * nothing in it is reachable from a unit test.
 *
 **********************************************************************/

'use strict';

const { setSourceLiveness } = require('./hub_metrics_source_liveness');
const { installHubAttestationMetrics } = require('./hub_metrics_attestation');
const { installHubCheckpointMetrics } = require('./hub_metrics_checkpoint');
const { installHubReorgRetractionMetrics } = require('./hub_metrics_reorg_retraction');
const { installHubOraclePublisherMetrics } = require('./hub_metrics_oracle_publisher');
const { LEVELS } = require('../validators/stake_share/levels.js');

/**
 * Register the hub's oracle-round heartbeat on an installed registry.
 *
 * Oracle-round freshness was observable only through getoraclesubmissions and
 * the /health probe, which are the same DB/RPC path: if that monitoring path
 * silently regresses, a wedged round loop is invisible everywhere. These series
 * give the scrape an independent detector, quorum loss included.
 *
 * Every value is read from live in-memory OracleRound state at scrape time, and
 * none of it touches the DB: Registry.render() is synchronous, so an async read
 * inside a collector would resolve after the response was already written.
 *
 * @param {{registry: ?object}} observability  installObservability() handle; registry is
 *                                            null unless METRICS_ENABLED.
 * @param {{getOracle: function}} hub  resolved LAZILY at scrape time, because
 *                                    startOracle() runs after the API installs
 *                                    observability and a config-only hub never
 *                                    mints an oracle at all.
 * @returns {boolean} true when the metrics were registered.
 */
function installHubOracleMetrics(observability, hub){
    const registry = observability && observability.registry;
    if(!registry || !hub || typeof hub.getOracle !== 'function') return false;

    const series = registerOracleSeries(registry);
    registry.addCollector(() => {
        collectOracleSeries(hub, series);
    });

    return true;
}

function registerOracleFailureCounters(registry){
    // Quorum loss is its own signal, distinct from the skip streak: a round evicted
    // at the finalization timeout never reached commit quorum, whereas a skipped
    // round may simply have had no submissions. OracleConsensus counts both seats
    // into _roundTimeouts (leader eviction and the follower PROPOSE-round timeout).
    const roundTimeouts = registry.counter({
        name: 'xchain_oracle_round_timeouts_total',
        help: 'Oracle rounds evicted before reaching commit quorum, leader and follower seats alike'
    });
    const abandonedRounds = registry.counter({
        name: 'xchain_oracle_abandoned_rounds_total',
        help: 'Oracle rounds this hub watched open and then recorded as abandoned, apart from other finalize-phase losses'
    });
    // Source-diversity collapse, and the opposite failure to the two above: the round
    // DID reach quorum and was signed normally, so nothing else here moves, while the
    // federation had only one uncorrelated upstream behind a pair that normally has two
    // and PRICE v0 went out with its outlier rejection gone.
    const singleSourceRounds = registry.counter({
        name: 'xchain_oracle_single_source_rounds_total',
        help: 'Oracle rounds finalized with one uncorrelated price source on a normally-multi-source pair'
    });
    const fallbackRounds = registry.counter({
        name: 'xchain_oracle_fallback_rounds_total',
        help: 'Oracle rounds this hub saw finalize via the fallback proposer because the deterministic leader did not propose'
    });
    return { roundTimeouts, abandonedRounds, singleSourceRounds, fallbackRounds };
}

// The oracle-round series, registered once per install.
function registerOracleSeries(registry){
    const lastFinalizedTs = registry.gauge({
        name: 'xchain_oracle_last_finalized_round_timestamp_seconds',
        help: 'Unix time of the last oracle round this hub saw finalized; stops advancing when rounds stop reaching quorum'
    });
    const currentRound = registry.gauge({
        name: 'xchain_oracle_current_round',
        help: 'Oracle round number the round timer last opened; flat means the round loop itself is wedged'
    });
    const skippedStreak = registry.gauge({
        name: 'xchain_oracle_consecutive_skipped_rounds',
        help: 'Trailing streak of oracle rounds that did not finalize'
    });
    const failures = registerOracleFailureCounters(registry);
    const priceSourceBoundRejects = registry.counter({
        name: 'xchain_oracle_price_source_bound_rejects_total',
        help: 'Count of upstream values dropped on the ingest bound per source',
        labelNames: ['source']
    });
    const priceSourceLive = registry.gauge({
        name: 'xchain_oracle_price_source_live',
        help: '1 when the source returned at least one usable price on this hub\'s last fetch, 0 when it did not',
        labelNames: ['source']
    });
    const priceSourceFetchAttempts = registry.counter({
        name: 'xchain_oracle_price_source_fetch_attempts_total',
        help: 'Cumulative fetch dispatches attempted per upstream price source',
        labelNames: ['source']
    });
    return {
        lastFinalizedTs,
        currentRound,
        skippedStreak,
        ...failures,
        priceSourceBoundRejects,
        priceSourceLive,
        priceSourceFetchAttempts
    };
}

// One scrape of the oracle-round series from live in-memory OracleRound state.
function collectOracleSeries(hub, {
    lastFinalizedTs,
    currentRound,
    skippedStreak,
    roundTimeouts,
    abandonedRounds,
    singleSourceRounds,
    fallbackRounds,
    priceSourceBoundRejects,
    priceSourceLive,
    priceSourceFetchAttempts
}){
    const oracle = hub.getOracle();
    if(!oracle) return;   // config-only hub: no rounds, so no series rather than a false zero
    // lastSuccessfulRoundTime is stamped by markRoundFinalized on a genuine
    // finalization and rehydrated from price_snapshots on restart, so the
    // series survives a bounce instead of resetting to "just now" and hiding
    // an in-progress outage. Null until the very first finalization: leave
    // the series ABSENT there, since a zero renders as a 1970 timestamp and
    // would page a hub that is merely still starting up.
    if(oracle.lastSuccessfulRoundTime) lastFinalizedTs.set({}, oracle.lastSuccessfulRoundTime / 1000);
    if(Number.isFinite(Number(oracle.currentRound))) currentRound.set({}, Number(oracle.currentRound));
    if(Number.isFinite(Number(oracle.consecutiveSkippedRounds))) {
        skippedStreak.set({}, Number(oracle.consecutiveSkippedRounds));
    }
    // Read through the consensus handle rather than getSubmissionsInfo(), whose
    // round_timeouts field is the same value behind an RPC that also queries the
    // DB; the point of these series is a detector that survives that path failing.
    // setMonotonic, not set: startOracle() mints a fresh OracleConsensus, and a
    // counter that walks backwards breaks every rate() over it.
    const consensus = oracle.oracleConsensus;
    if(consensus && Number.isFinite(Number(consensus._roundTimeouts))) {
        roundTimeouts.setMonotonic({}, Number(consensus._roundTimeouts));
    }
    if(consensus && isNum(consensus._abandonedRounds)) {
        abandonedRounds.setMonotonic({}, Number(consensus._abandonedRounds));
    }
    if(consensus && Number.isFinite(Number(consensus._singleSourceRounds))) {
        singleSourceRounds.setMonotonic({}, Number(consensus._singleSourceRounds));
    }
    if(consensus && Number.isFinite(Number(consensus._fallbackRounds))) {
        fallbackRounds.setMonotonic({}, Number(consensus._fallbackRounds));
    }
    const boundRejects = oracle.priceFetcher && oracle.priceFetcher['_boundRejects'];
    if(boundRejects) {
        for(const [source, count] of Object.entries(boundRejects)) {
            if(Number.isFinite(count)) priceSourceBoundRejects.setMonotonic({ source }, count);
        }
    }
    const fetchAttempts = oracle.priceFetcher && oracle.priceFetcher['_fetchAttempts'];
    if(fetchAttempts) {
        for(const [source, count] of Object.entries(fetchAttempts)) {
            if(Number.isFinite(count)) priceSourceFetchAttempts.setMonotonic({ source }, count);
        }
    }
    const sourceLiveness = oracle.priceFetcher && oracle.priceFetcher.lastSourceLiveness;
    setSourceLiveness(priceSourceLive, sourceLiveness);
}


// A real, finite reading. Null / undefined / '' are MISSING readings, and
// Number() maps every one of them to 0, so they have to be rejected first.
function isNum(v){
    return v !== null && v !== undefined && v !== '' && Number.isFinite(Number(v));
}

/**
 * Register the operator's stake share against the STAKE_WEIGHTED_QUORUM commit
 * gate on an installed registry.
 *
 * The oracle series above detect a halt that is ALREADY happening (rounds
 * timing out, the skip streak climbing). These detect the halt that has not
 * happened yet: the two-thirds weighted gate counts community stake in its
 * denominator whether or not that stake ever signs, so the last round before an
 * outage looks exactly like the first round after it stops finalizing. The
 * margin is the only thing that moves in advance, and `stakes_to_halt` is it in
 * the unit that matters - how many more community stakers the size of the
 * biggest one already staked the federation can absorb (a prior outage saw
 * five of eight equal stakes, so the answer was zero and nothing said so).
 *
 * Alert on stakes_to_halt <= 1 or meets_gate == 0; a snapshot the gate fails closed on
 * (level blocked) reports both as 0. Values are read from the
 * watcher's in-memory monitor at scrape time and touch neither DB nor network,
 * because Registry.render() is synchronous.
 *
 * @param {{registry: ?object}} observability  installObservability() handle.
 * @param {{stakeShareWatcher: ?object}} hub   resolved LAZILY at scrape time; the
 *                                             watcher is minted in startCapabilities().
 * @returns {boolean} true when the metrics were registered.
 */
function installHubStakeShareMetrics(observability, hub){
    const registry = observability && observability.registry;
    if(!registry || !hub) return false;

    const series = registerStakeShareSeries(registry);
    registry.addCollector(() => {
        collectStakeShareSeries(hub, series);
    });

    return true;
}

// The stake-share series, one label set per watched chain and capability.
function registerStakeShareSeries(registry){
    const labelNames = ['chain', 'capability'];
    const shareRatio = registry.gauge({
        name: 'xchain_stake_share_ratio',
        help: 'Operator share of source-deduped active stake for a capability (0-1); the weighted commit gate needs the SIGNING share above 2/3',
        labelNames
    });
    const headroom = registry.gauge({
        name: 'xchain_stake_share_headroom',
        help: 'Third-party stake this chain/capability can still absorb before the strict two-thirds commit gate (3*tally > 2*S) is lost; added stake must stay strictly below this value; zero or negative means the gate is already lost',
        labelNames
    });
    const stakesToHalt = registry.gauge({
        name: 'xchain_stake_share_stakes_to_halt',
        help: 'New community stakes (each the size of the largest third-party stake already present, floored at MIN_STAKE) needed to push the federation under the weighted commit gate; 1 means the next staker halts rounds, 0 means it already happened',
        labelNames
    });
    const meetsGate = registry.gauge({
        name: 'xchain_stake_share_meets_gate',
        help: '1 when operator stake alone can still clear the two-thirds weighted commit gate for this chain/capability, 0 when it cannot',
        labelNames
    });
    const alerting = registry.gauge({
        name: 'xchain_stake_share_alerting',
        help: '1 when any watched chain/capability sits within one new stake of the weighted commit gate, or under it'
    });
    return { shareRatio, headroom, stakesToHalt, meetsGate, alerting };
}

// One scrape of the stake-share series from the watcher's in-memory monitor.
function collectStakeShareSeries(hub, { shareRatio, headroom, stakesToHalt, meetsGate, alerting }){
    // Rebuild every series from scratch each pass. Skipping set() on an unmeasured
    // reading leaves the PREVIOUS sample registered, so the absent-on-unavailable
    // rule below degraded silently into "keep serving the last healthy number":
    // after a failed indexer read every later scrape still rendered meets_gate 1
    // as a current measurement. This collector is the sole writer of these five
    // gauges and re-derives all of them from the watcher's entry set immediately
    // below, inside this same synchronous pass, so a reset can never drop a
    // still-valid reading; it drops only readings nothing re-measured. Reset
    // BEFORE the watcher guard so a hub that LOSES its watcher goes quiet too,
    // which is what that guard already intends for a hub that never had one.
    shareRatio.reset();
    headroom.reset();
    stakesToHalt.reset();
    meetsGate.reset();
    alerting.reset();
    const watcher = hub.stakeShareWatcher;
    // No watcher (config-only hub) or no operator sources configured: emit no
    // series at all rather than a zero, which would read as a lost gate and page.
    if(!watcher || !watcher.monitor) return;
    alerting.set({}, watcher.monitor.isAlerting() ? 1 : 0);
    for(const e of watcher.monitor.entries.values()){
        const labels = { chain: e.chain, capability: e.capability };
        // An entry with nothing measured (unavailable / unconfigured) carries
        // nulls. Leave those series ABSENT: a gap is honest about a missing
        // reading, a zero is a false claim that the share collapsed.
        // Null-checked BEFORE Number(), which turns both null and '' into a
        // perfectly finite 0 - the exact false zero this guard exists to avoid.
        if(isNum(e.shareRatio))   shareRatio.set(labels, Number(e.shareRatio));
        if(isNum(e.headroom))     headroom.set(labels, Number(e.headroom));
        if(isNum(e.stakesToHalt)) stakesToHalt.set(labels, Number(e.stakesToHalt));
        if(typeof e.meetsGate === 'boolean') meetsGate.set(labels, e.meetsGate ? 1 : 0);
        // A blocked snapshot is a measured state, not a missing reading: the quorum predicate
        // fails closed for every signer set over it, so the gate is lost and these two series
        // say so, which keeps the documented alert rule firing for it as it does for a halt.
        if(e.level === LEVELS.BLOCKED){
            stakesToHalt.set(labels, 0);
            meetsGate.set(labels, 0);
        }
    }
}

/**
 * Register the number of governance proposals still voting after the overdue
 * threshold on an installed registry.
 *
 * @param {{registry: ?object}} observability  installObservability() handle.
 * @param {object} hub  governance is resolved lazily at scrape time.
 * @returns {boolean} true when the metric was registered.
 */
function installHubGovernanceOverdueMetrics(observability, hub){
    const registry = observability && observability.registry;
    if(!registry || !hub) return false;

    const overdue = registry.gauge({
        name: 'xchain_governance_overdue_proposals',
        help: 'governance proposals still in voting past the overdue threshold'
    });
    registry.addCollector(() => {
        overdue.reset();
        const governance = hub.governance;
        if(!governance) {
            overdue.set({}, 0);
            return;
        }
        if(Number.isInteger(governance._overdueCount) && governance._overdueCount >= 0) {
            overdue.set({}, governance._overdueCount);
        }
    });

    return true;
}

function installHubArchiveQuarantineMetrics(observability, hub){
    const registry = observability && observability.registry;
    if(!registry || !hub) return false;
    const quarantined = registry.gauge({
        name: 'xchain_anchor_quarantined_rows',
        help: 'Archive rows currently quarantined after deterministic self or follower verification failure'
    });
    registry.addCollector(() => {
        quarantined.reset();
        const publisher = hub.stateAnchorPublisher;
        quarantined.set({}, publisher ? Number(publisher._archiveQuarantineCount) || 0 : 0);
    });
    return true;
}


module.exports = {
    installHubOracleMetrics,
    installHubStakeShareMetrics,
    installHubGovernanceOverdueMetrics,
    installHubAttestationMetrics,
    installHubCheckpointMetrics,
    installHubReorgRetractionMetrics,
    installHubOraclePublisherMetrics,
    installHubArchiveQuarantineMetrics
};
