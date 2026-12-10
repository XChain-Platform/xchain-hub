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
 * XChain Hub - Price Aggregator: the capability coverage mark
 *
 * An indexer off BTC reads signer stake for a v5/v6 ATTEST head and a PRICE batch
 * from the mirrored capability_snapshots table at the batch's BTC anchor, and a row
 * that has not arrived yet reads as stake zero: a terminal `invalid: insufficient
 * signer stake` that is never re-judged. The mark is what lets it wait instead. It is
 * the highest BTC height H such that every height at or below H holds a written
 * `attestation` and `price` snapshot, or a read that resolved empty, on this hub.
 *
 * EVIDENCE, NEVER TIMING. Every hub derives these two capabilities, a signing hub
 * included, through the same shared writer its consensus path uses; the rows are
 * byte-identical and INSERT IGNORE makes either order a no-op, so the mark rests on
 * rows this hub holds rather than on how long its rounds take to settle.
 *
 * CONTIGUOUS AND DURABLE. The mark advances one height at a time and only over heights
 * resolved for both capabilities, so a height that never resolves holds it until that
 * height is written or resolved empty (a truncated set counts: every hub refuses it
 * alike), however far the tip moves on. It is stored in the hub DB beside the rows it
 * vouches for, never lowered, and a cold hub with no stored mark takes its first one
 * from a peer catch-up of capability_snapshots that completed against a usable peer,
 * or, with no peer to wait for, from its own first pass that resolves anything.
 *
 * BOUNDED. The ready frame and every heartbeat carry `capability_coverage: 1` and the
 * hub's BTC tip while this hub advertises; a mark that sits behind the tip without
 * moving for HUB_CAPABILITY_COVERAGE_STALL_S withdraws the flag, so no indexer holds on
 * a hub that cannot make progress.
 *
 ********************************************************************/

const nodeUtil = require('node:util');
const { DERIVED_CAPABILITIES, COVERAGE_CAPABILITIES,
        PRICE_CAP_DERIVE_MAX_PER_TICK, COVERAGE_STALL_BOUND_MS } = require('../derived_capabilities.js');
const { getLogger } = require('../../../observability');
const logger = getLogger();

// True once this hub's peer catch-up has finished capability_snapshots against at least
// one usable peer. A catch-up with no usable peer reports itself caught up so that
// admission is not gated on it, which proves nothing about the rows, so it never seeds.
function peerCatchupSeeded(hub) {
    let pc = hub && hub.peerCatchup;
    if (!pc || typeof pc.tableCaughtUp !== 'function') return false;
    if (!(Number(pc.lastUsablePeerCount) > 0)) return false;
    try { return pc.tableCaughtUp('capability_snapshots') === true; }
    catch (e) { return false; }
}

// Where a cold mark can come from. 'peer' is a completed catch-up that may still finish:
// it has a usable peer none of which refused capability_snapshots, or it has not started
// or its boot grace has not run out. 'self' is a hub with no peer to wait for, no
// catch-up object or a grace that ran out with no usable peer, whose own derivation is
// then the only source of its rows, so its first pass that resolves anything seeds the
// mark at its window start. That seed claims the heights below the window without
// evidence, so a batch anchored there takes today's verdict path. Null means no seed can
// come, so the hub stops advertising and an indexer takes today's verdict path.
function seedSource(pc) {
    if (!pc) return 'self';
    if (Number(pc.lastUsablePeerCount) > 0) {
        if (typeof pc.tableCaughtUp !== 'function') return null;
        return (pc.unserved instanceof Map && pc.unserved.has('capability_snapshots')) ? null : 'peer';
    }
    if (pc.started === false) return 'peer';
    return Date.now() < Number(pc.bootGraceUntil || 0) ? 'peer' : 'self';
}

// Whether any coverage-pair height in [from, t] has resolved, written or empty.
function windowResolved(from, t) {
    return COVERAGE_CAPABILITIES.some(c =>
        [...this.coveredBlocks(this._capDerivedBlocks, c)].some(b => b >= from && b <= t));
}

// Record that the mark moved (or was first set), which restarts the stall clock.
function noteProgress() {
    this._capCoverageProgressAt = Date.now();
    this._capCoverageStallLogged = false;
}

// Read the stored mark once. A failed read leaves the mark unloaded, which stops this
// hub seeding or advancing it until a later pass reads it: a seed taken while a higher
// stored mark exists would later overwrite that mark with a lower one.
async function readStoredMark() {
    let db = this.db;
    if (!db || typeof db.getCapabilityCoverageMark !== 'function') { this._capCoverageLoaded = true; return; }
    try {
        let stored = await db.getCapabilityCoverageMark(this.hub ? this.hub.network : null);
        if (stored !== null && stored !== undefined && Number.isSafeInteger(stored)) {
            this._capCoverageStored = stored;
            if (this._capCoverageMark === null || stored > this._capCoverageMark) this._capCoverageMark = stored;
        }
        this._capCoverageLoaded = true;
    } catch (e) {
        this._capCoverageLoad = null;
        logger.warn(nodeUtil.format('PriceAggregator: could not read the capability coverage mark; '
            + 'publishing no coverage until it reads:', e && e.message ? e.message : e));
    }
}

// Store the mark when it moved past the stored one. A failed write is retried on the
// next advance, and the in-process mark stands meanwhile because the rows behind it exist.
async function storeMark(height) {
    let db = this.db;
    if (!db || typeof db.saveCapabilityCoverageMark !== 'function') return;
    if (this._capCoverageStored !== null && height <= this._capCoverageStored) return;
    try {
        await db.saveCapabilityCoverageMark(this.hub ? this.hub.network : null, height);
        this._capCoverageStored = height;
    } catch (e) {
        logger.warn(nodeUtil.format('PriceAggregator: could not store the capability coverage mark:',
            e && e.message ? e.message : e));
    }
}

module.exports = {

    // The capabilities one derivation pass resolves: every name whose consensus writer
    // does not run here, plus the coverage pair, which every hub derives for itself.
    capabilitiesToCover() {
        return DERIVED_CAPABILITIES.filter(c => COVERAGE_CAPABILITIES.includes(c) || !this.runsConsensusFor(c));
    },

    loadCapabilityCoverageMark() {
        if (!this._capCoverageLoad) this._capCoverageLoad = readStoredMark.call(this);
        return this._capCoverageLoad;
    },

    // The published coverage height, or -1 for no claim (no mark yet, or derivation off).
    capabilityCoverageHeight() {
        if (!this.priceCapabilityDerivationEnabled()) return -1;
        return (this._capCoverageMark === null) ? -1 : this._capCoverageMark;
    },

    // Whether this hub tells its indexers to hold on the mark. It must have one, or a seed
    // that can still come (seedSource): a hub whose usable peer refused capability_snapshots
    // can never publish, so it never advertises, and a stalled mark withdraws it.
    capabilityCoverageAdvertised() {
        if (!this.priceCapabilityDerivationEnabled()) return false;
        if (this.capabilityCoverageStalled()) return false;
        if (this._capCoverageMark !== null) return true;
        return seedSource(this.hub && this.hub.peerCatchup) !== null;
    },

    // The hub-side bound on a hold. A mark that has sat below the BTC tip without moving for
    // the stall bound (or that never seeded) means this hub cannot make progress, so it
    // withdraws the advertisement, which every connected indexer reads off the next
    // heartbeat, and says so loudly once. An indexer then takes today's verdict path. The
    // clock runs only while the mark is behind: a mark at the tip restarts it, so a long
    // gap between BTC blocks never reads as a stall when the next block lands.
    capabilityCoverageStalled() {
        let mark = this._capCoverageMark;
        let tip  = this._capCoverageTip;
        if (mark !== null && Number.isSafeInteger(tip) && mark >= tip) { noteProgress.call(this); return false; }
        if (Date.now() - this._capCoverageProgressAt <= COVERAGE_STALL_BOUND_MS) return false;
        if (!this._capCoverageStallLogged) {
            this._capCoverageStallLogged = true;
            logger.error('PriceAggregator: the capability coverage mark (' + (mark === null ? 'none' : mark)
                + ') has not advanced for ' + Math.round(COVERAGE_STALL_BOUND_MS / 1000) + 's; withdrawing the '
                + 'capability_coverage advertisement so indexers take their ordinary verdict path.');
        }
        return true;
    },

    // The hub's own BTC tip as last resolved, for the ready frame and every heartbeat. It
    // is existence evidence only, node-local and hashed nowhere. Null when never resolved.
    capabilityBtcTip() {
        return Number.isSafeInteger(this._capCoverageTip) ? this._capCoverageTip : null;
    },

    // The cached tip only rises, so two sources a block apart never make it flicker. A tip
    // that moves past a mark which had caught up starts the stall clock now.
    noteCapabilityBtcTip(tip) {
        if (!Number.isSafeInteger(tip) || tip <= 0) return;
        let mark = this._capCoverageMark, last = this._capCoverageTip;
        if (last !== null && tip <= last) return;
        if (mark !== null && (last === null || mark >= last) && tip > mark) noteProgress.call(this);
        this._capCoverageTip = tip;
    },

    // The lowest height a pass may forget for `capability`. Heights above the mark are
    // what the mark advances over, so they are kept however far below the window they sit.
    capabilityPruneFloor(capability, from) {
        let mark = this._capCoverageMark;
        if (mark === null || !COVERAGE_CAPABILITIES.includes(capability)) return from;
        return Math.min(from, mark + 1);
    },

    // The unresolved pairs just above the mark, oldest first, up to half the pass budget.
    // The mark moves only when its lowest gap closes, so after downtime this is what lets
    // a held indexer go on; the other half keeps the tip window newest-first as before.
    capabilityCoverageFrontier(t) {
        let mark = this._capCoverageMark;
        if (mark === null || !this._capCoverageLoaded) return [];
        let budget = Math.ceil(PRICE_CAP_DERIVE_MAX_PER_TICK / 2);
        let todo = [];
        for (let b = mark + 1; b <= t && todo.length < budget; b++) {
            for (let capability of COVERAGE_CAPABILITIES) {
                if (todo.length < budget && !this.coveredBlocks(this._capDerivedBlocks, capability).has(b))
                    todo.push({ capability: capability, block: b });
            }
        }
        return todo;
    },

    // After a pass: seed a cold mark (from a completed peer catch-up, or from this pass on a
    // hub with no peer to wait for), then advance it over every height both capabilities
    // now cover, and store it when it moved.
    async advanceCapabilityCoverage(from, t) {
        if (!this._capCoverageLoaded) return;
        this.noteCapabilityBtcTip(t);
        let before = this._capCoverageMark;
        if (before === null) {
            let source = seedSource(this.hub && this.hub.peerCatchup);
            if (source === null || (source === 'peer' && !peerCatchupSeeded(this.hub))) return;
            // A pass that resolved nothing in its window (no network, no Bitcoin view) is no
            // evidence this hub can cover anything, so it seeds nothing; the stall bound then
            // withdraws the advertisement if that lasts.
            if (!windowResolved.call(this, from, t)) return;
            this._capCoverageMark = from - 1;
        }
        let h = this._capCoverageMark;
        while (h < t && COVERAGE_CAPABILITIES.every(c => this.coveredBlocks(this._capDerivedBlocks, c).has(h + 1))) h++;
        this._capCoverageMark = h;
        if (before === null || h > before) noteProgress.call(this);
        if (h >= 0) await storeMark.call(this, h);
    }

};
