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
 * XChain Hub - Hub DB Admission Sampling
 *
 * Where the height watermark gets its readings: the one accessor every
 * carrier stamps, the hub handle the sample pass reads tips from, and the
 * pass itself (durable floor, tip observations, the anchor queue-drain cap).
 *
 ********************************************************************/

const nodeUtil = require('node:util');
const { getLogger } = require('../../observability');
const hubConfig = require('../../config');
const HubDbPeerCatchup = require('./peer_catchup.js');
const { createRewardJournalHold } = require('./admission_sampling/reward_journal_hold.js');
const logger = getLogger();

class HubDbAdmissionSampling {

    isCaughtUp() {
        let provider = this._admissionHub && this._admissionHub.peerCatchup;
        if (!provider) return true;
        if (typeof provider.isCaughtUp !== 'function') return false;
        try { return provider.isCaughtUp() === true; }
        catch (e) { return false; }
    }

    holdAdmissionHeightsAtFloor(heights) {
        let floor = this._admissionHoldFloor || {};
        let held = {};
        for (let table of Object.keys(heights || {})) {
            let floorEntry = floor[table];
            if (!floorEntry || typeof floorEntry !== 'object') continue;
            let entry = {};
            for (let chain of Object.keys(heights[table] || {})) {
                let floorHeight = floorEntry[chain];
                if (!Number.isSafeInteger(floorHeight) || floorHeight < 0) continue;
                entry[chain] = Math.min(heights[table][chain], floorHeight);
            }
            if (Object.keys(entry).length > 0) held[table] = entry;
        }
        return held;
    }

    // The `heights` object every carrier stamps. One accessor so the heartbeat, the ready
    // frame and the ten REST snapshot pages cannot drift into publishing three different
    // shapes, which a consumer on any one of the three could not tell from a real claim.
    admissionHeights(nowMs, caughtUp) {
        if (!this.admissionWatermark) return {};
        let heights = this.admissionWatermark.heights(nowMs);
        let ready = (caughtUp === undefined) ? this.isCaughtUp() : caughtUp;
        return ready ? heights : this.holdAdmissionHeightsAtFloor(heights);
    }

    // The `landed` object every carrier stamps, beside `heights`. A hub that has not caught
    // up publishes none, like the heights hold, because its own mirror may lack the rows.
    landedMap(caughtUp) {
        if (!this.landingWatermark) return {};
        let ready = (caughtUp === undefined) ? this.isCaughtUp() : caughtUp;
        return ready ? this.landingWatermark.landed() : {};
    }

    async sampleLanding(hub) {
        let lw = this.landingWatermark;
        if (!lw || lw.relay || typeof hub.resolveLandingReadings !== 'function') return;
        let chains = this.admissionWatermark.federationChains;
        let before = {};
        for (let c of chains) before[c] = lw.ingestMark(c);
        let readings = await hub.resolveLandingReadings(chains);
        for (let c of Object.keys(readings || {})) lw.observe(c, readings[c], before[c], lw.ingestMark(c));
    }

    trackLandingRelay(source) {
        let lw = this.landingWatermark;
        if (!lw || !lw.relay || !source || typeof source.fetchPage !== 'function'
            || typeof source.run !== 'function') return false;
        if (!this._landingRelaySources) this._landingRelaySources = new WeakSet();
        if (this._landingRelaySources.has(source)) return true;
        this._landingRelaySources.add(source);

        let pending;
        let fetchPage = source.fetchPage.bind(source);
        source.fetchPage = async (...args) => {
            let page = await fetchPage(...args);
            if (page && typeof page === 'object'
                && Object.prototype.hasOwnProperty.call(page, 'landed')) {
                pending = page.landed;
            }
            return page;
        };

        let run = source.run.bind(source);
        source.run = async (...args) => {
            pending = undefined;
            try {
                let result = await run(...args);
                let complete = typeof source.allCaughtUp === 'function' && source.allCaughtUp();
                if (complete && pending !== undefined) lw.republishFrom(pending);
                return result;
            } finally {
                pending = undefined;
            }
        };
        return true;
    }

    trackCatchupStores(source) {
        if (!source || typeof source.storeRow !== 'function' || typeof source.run !== 'function') return false;
        if (!this._catchupStoreSources) this._catchupStoreSources = new WeakSet();
        if (this._catchupStoreSources.has(source)) return true;
        this._catchupStoreSources.add(source);
        let stored = 0;
        const wrapStore = (name, countRows) => {
            if (typeof source[name] !== 'function') return;
            const original = source[name].bind(source);
            source[name] = async (...args) => {
                const result = await original(...args);
                stored += countRows(args);
                return result;
            };
        };
        wrapStore('storeRow', () => 1);
        wrapStore('storeRound', args => Array.isArray(args[1]) ? args[1].length : 0);
        const run = source.run.bind(source);
        source.run = async (...args) => {
            stored = 0;
            try { return await run(...args); }
            finally {
                const count = stored;
                stored = 0;
                if (count > 0) {
                    try { this.dropAllForResync('peer catch-up stored ' + count + ' row(s)'); }
                    catch (e) { logger.warn('HubDbBroadcaster: could not resync after peer catch-up stores'); }
                }
            }
        };
        return true;
    }

    // Attach the hub the watermark is sampled from, and start sampling.
    //
    // The broadcaster is constructed with (p2pConfig, db) and has no hub handle, so the
    // two things the watermark needs live behind this call: the per-chain admission tip
    // (XChainHub.resolveAdmissionTips, the DECODER tip rather than the committed tip that
    // a barriered indexer freezes) and the anchor rail's deferred reward-attest queue.
    attachAdmissionSource(hub) {
        if (!hub) return false;
        this._admissionHub = hub;
        if (this.landingWatermark) this.landingWatermark.trackIngest(hub.priceAggregator);
        let startPeerCatchup = false;
        if (!hub.peerCatchup && hub.peerManager && this.db) {
            hub.peerCatchup = new HubDbPeerCatchup({
                db: this.db,
                hub,
                peerManager: hub.peerManager,
                network: hub.network || '',
                feedKey: hubConfig.HUB_FEED_API_KEY || '',
                // Persist peer rows already refused, so a restart does not re-verify and re-log them.
                refusalMemoPath: HubDbPeerCatchup.DEFAULT_REFUSAL_MEMO_PATH
            });
            startPeerCatchup = true;
        }
        this.trackLandingRelay(hub.peerCatchup);
        this.trackCatchupStores(hub.peerCatchup);
        if (startPeerCatchup) {
            hub.peerCatchup.start().catch((e) =>
                logger.error(nodeUtil.format('HubDbBroadcaster: initial peer catch-up failed:',
                    e && e.message ? e.message : e)));
        }
        if (this._admissionTimer) return true;
        // Skip a tick while the previous pass is still running, the house single-flight rule
        // for hub polls: two passes in flight would write the persisted floor out of order.
        let tick = () => {
            if (this._admissionSampling) return;
            this._admissionSampling = this.sampleAdmission().catch((e) =>
                logger.error(nodeUtil.format('HubDbBroadcaster: admission watermark sample failed:', e && e.message ? e.message : e)))
                .finally(() => { this._admissionSampling = null; });
        };
        this._admissionTimer = setInterval(tick, this.admissionSampleMs);
        if (this._admissionTimer.unref) this._admissionTimer.unref();
        tick();
        return true;
    }

    // The capability coverage entry: the aggregator's coverage mark, the height through
    // which this hub holds every `attestation` and `price` snapshot. -1 (no entry) when
    // no aggregator can say, which withholds the entry rather than guessing one.
    sampleCapabilityCoverage(hub, w) {
        let agg = hub.priceAggregator;
        let covered = (agg && typeof agg.capabilityCoverageHeight === 'function')
            ? agg.capabilityCoverageHeight() : -1;
        w.setTableCap('capability_snapshots', 'BTC', Number.isSafeInteger(covered) ? covered : -1);
    }

    // Refresh the hub's own BTC tip for the frames from the fresh pushed tip, the source a
    // batch publisher prefers for its anchor. It is a DB read that touches no consensus-input
    // monitor, so sampling it every heartbeat cannot hasten that monitor's alert. A failed,
    // stale or null read keeps the last good tip, which holds less, never more; on a hub
    // with no pushed tip the derivation pass supplies it.
    async sampleCapabilityTip(hub) {
        let agg = hub.priceAggregator;
        if (!agg || typeof agg.noteCapabilityBtcTip !== 'function' || typeof hub.resolveFreshPushedBtcTip !== 'function') return;
        let tip = null;
        try { tip = await hub.resolveFreshPushedBtcTip(); }
        catch (e) { return; }
        let n = Number(tip && tip.blockHeight);
        if (Number.isSafeInteger(n) && n > 0) agg.noteCapabilityBtcTip(n);
    }

    // Refresh the tip off each heartbeat, single-flight, so the next heartbeat carries a
    // tip at most one heartbeat interval old rather than one admission sample old.
    refreshCapabilityTip() {
        let hub = this._admissionHub;
        if (!hub || this._capTipRefresh || !this.capabilityCoverageAdvertised()) return;
        this._capTipRefresh = this.sampleCapabilityTip(hub).finally(() => { this._capTipRefresh = null; });
    }

    // A ready frame sent before the first sample finishes still carries a tip: resolve it once here.
    async ensureCapabilityTip() {
        let hub = this._admissionHub;
        let agg = hub && hub.priceAggregator;
        if (agg && typeof agg.capabilityBtcTip === 'function' && agg.capabilityBtcTip() === null
            && this.capabilityCoverageAdvertised()) await this.sampleCapabilityTip(hub);
    }

    // The frame fields that carry the capability coverage advertisement: `capability_coverage: 1`
    // plus the hub's BTC tip as `btc_tip`. Both ride the ready frame and EVERY heartbeat, so
    // a heartbeat without the flag withdraws the advertisement on a live connection. An
    // empty object when not advertised.
    capabilityCoverageFields() {
        if (!this.capabilityCoverageAdvertised()) return {};
        let fields = { capability_coverage: 1 };
        let tip = this._admissionHub.priceAggregator.capabilityBtcTip();
        if (tip !== null) fields.btc_tip = tip;
        return fields;
    }

    // Whether the frames advertise capability coverage, which tells an indexer to
    // hold a stake-checked batch anchored above heights.capability_snapshots.BTC, or while
    // that entry is absent. A relay mints no coverage of its own and its upstream's
    // advertisement does not reach it, so it never advertises and its indexers keep
    // today's verdict path.
    capabilityCoverageAdvertised() {
        let w = this.admissionWatermark;
        let agg = this._admissionHub && this._admissionHub.priceAggregator;
        if (!w || w.relay || !agg || typeof agg.capabilityCoverageAdvertised !== 'function') return false;
        // A throw here would drop the whole ready frame inside its catch, so it reads as no.
        try { return agg.capabilityCoverageAdvertised() === true; }
        catch (e) { return false; }
    }

    // One sampling pass: the durable floor once, then this hub's own tip observations, the
    // anchor queue-drain cap, and the floor written back.
    //
    // Every step degrades to "no entry" rather than to a guess, because a watermark entry
    // this hub cannot justify is a completeness claim over rows it may not hold.
    async sampleAdmission() {
        let hub = this._admissionHub;
        let w   = this.admissionWatermark;
        if (!hub || !w) return;

        if (!this._admissionFloorLoaded) {
            this._admissionFloorLoaded = true;
            if (this.db && typeof this.db.getAdmissionWatermarkFloor === 'function') {
                try {
                    this._admissionHoldFloor = w.setFloor(await this.db.getAdmissionWatermarkFloor(hub.network));
                }
                catch (e) {
                    logger.warn(nodeUtil.format('HubDbBroadcaster: could not read the admission watermark floor; this hub '
                        + 'publishes no heights until its own tip observations age past one round window:',
                        e && e.message ? e.message : e));
                }
            }
        }

        if (typeof hub.resolveAdmissionTips === 'function') {
            let tips = await hub.resolveAdmissionTips(w.federationChains);
            let at   = Date.now();
            for (let c of Object.keys(tips || {})) w.observeTip(c, tips[c], at);
        }

        await this.sampleLanding(hub);
        await this.sampleCapabilityTip(hub);

        // The anchor-attest queue-drain rule. A queued entry at snapshot S means
        // the row for S is not written yet, so the entry may not pass S - 1. An empty queue
        // clears the cap and the generic bounded advance applies, once the journal is read.
        let pub    = hub.stateAnchorPublisher;
        let btcTip = w.settledHeight('BTC', Date.now());
        let floor  = (pub && typeof pub.deferredRewardAttestFloor === 'function')
            ? pub.deferredRewardAttestFloor(undefined, btcTip) : null;
        if (!this._rewardJournalHold) this._rewardJournalHold = createRewardJournalHold();
        let caps   = [this._rewardJournalHold.cap(pub, w, btcTip), floor === null ? null : floor - 1].filter(c => c !== null);
        w.setTableCap('anchor_reward_attestations', 'BTC', caps.length === 0 ? null : Math.min(...caps));

        this.sampleCapabilityCoverage(hub, w);

        if (this.db && typeof this.db.saveAdmissionWatermarkFloor === 'function') {
            try {
                let caughtUp = this.isCaughtUp();
                let published = this.admissionHeights(undefined, caughtUp);
                await this.db.saveAdmissionWatermarkFloor(hub.network, published);
                if (caughtUp) this._admissionHoldFloor = JSON.parse(JSON.stringify(published));
            }
            catch (e) {
                logger.warn(nodeUtil.format('HubDbBroadcaster: could not persist the admission watermark floor; a restart '
                    + 'will republish nothing for one round window:', e && e.message ? e.message : e));
            }
        }
    }
}

module.exports = HubDbAdmissionSampling;
