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
 * XChain Hub - Shared SpendGuard (flag-day Pkg 9 effector spend policy)
 *
 * One pre-send choke point for every hub effector that spends real coin on-chain
 * (OraclePublisher, AttestationPublisher, StateAnchorPublisher,
 * FullNodeChallengeRound). It composes the three fail-safe, fail-closed gates
 * those four sites previously grew ad hoc and inconsistently:
 *
 *   1. Balance floor        - never spend down past a configured wallet floor,
 *                             and never spend when the balance is unreadable
 *                             (null => blocked; a broken balance source must not
 *                             become a green light on a money path).
 *   2. Rolling fee-window   - a per-window ceiling on spend, tracked two ways
 *      cap, CLAMPED at $2000   that both trip: a broadcast COUNT (the legacy
 *                             SpendCeiling) and a cost-weighted USD-cents budget.
 *                             The USD budget is HARD-CLAMPED at $2000 (the
 *                             platform AML admission ceiling, operator-decided
 *                             2026-07-17): an operator can lower it but can never
 *                             configure a hub to spend more than $2000 per window.
 *   3. Per-capability        - a runtime pause, togglable per effector by
 *      runtime pause          capability label without a restart, and saved with
 *                             the spend window once persistTo() is armed, so a
 *                             restart cannot silently lift it. Gating lives
 *                             at the broadcast choke point (check()/allow()), so a
 *                             pause halts the PRIMARY (leader/live) spend path, not
 *                             only the queue-sweep path (the fe3aedbf kill-switch
 *                             was inert on the primary path; this is the fix).
 *
 * Fail-safe invariants (mirrors SpendCeiling):
 *   - Every gate can only ever REDUCE spend. A misconfiguration cannot make an
 *     effector spend MORE, or spend twice.
 *   - check()/allow() are pure pre-send predicates. record() is called only AFTER
 *     a broadcast actually went out, so deferred/failed sends consume no budget.
 *   - A caller that AWAITS its send uses reserve()/commit()/release() instead: the
 *     pure-predicate pair leaves a window in which concurrent callers all pass the
 *     same check before any of them records, and all spend past the cap.
 *     release() on every non-send exit keeps "failed sends consume no budget" true.
 *   - The window SURVIVES a restart for any effector that calls persistTo() at
 *     start(). Without it both windows are memory-only, so a restart
 *     restores the full allowance and a crash-loop spends one window's budget per
 *     restart - a gate that a misconfiguration (or a bad deploy) can make spend
 *     MORE, which is exactly what the first invariant forbids.
 *   - Once persistTo() has armed that store, a spend it cannot RECORD is a spend it
 *     refuses: reserve() rolls its reservation back and returns null when the write
 *     fails, and check()/allow() refuse while the store stays broken. A hub on a
 *     read-only disk goes visibly silent rather than authorising an unrecorded spend
 *     whose budget the next restart hands straight back.
 *   - The USD cap is default-ON (config-default-enabled): unset config
 *     yields the $2000 clamp, not "disabled". Per-broadcast cost defaults to a
 *     conservative estimate; a caller that knows the real fee passes it to
 *     record()/check() and the budget tracks actual spend.
 *
 * Config keys (env first, then hub p2pConfig, matching the publishers' convention):
 *   <PREFIX>_MAX_PUBLISHES_PER_WINDOW      integer count cap (SpendCeiling; <=0 => off)
 *   <PREFIX>_SPEND_WINDOW_MS               window length in ms (default 1h)
 *   <PREFIX>_MAX_SPEND_USD_CENTS_PER_WINDOW USD-cents budget; clamped to <= 200000
 *   <PREFIX>_EST_SPEND_USD_CENTS           per-broadcast cost estimate (default 100)
 *   <PREFIX>_MIN_BALANCE                   wallet floor (native coin; default 0)
 *
 * A module-level registry keyed by capability label backs the runtime-pause
 * control surface (an operator RPC can pause/resume an effector by name).
 *
 ********************************************************************/

'use strict';

const path = require('path');

const SpendCeiling = require('../providers/effector_spend/spend_ceiling.js');
const hubConfig = require('../config');
const { getLogger } = require('../observability');
const logger = getLogger();
// The await-safe reservation and the restart persistence live in
// src/providers/effector_spend/ and are installed on the prototype below, so every
// effector keeps calling guard.<method>() on the one class this file exports.
const reservationMethods = require('../providers/effector_spend/reservation.js');
const persistenceMethods = require('../providers/effector_spend/persistence.js');

// $2000 AML admission ceiling, in USD cents. The hard clamp on the per-window
// spend budget: no operator config can raise the effective cap above this.
const HARD_CAP_USD_CENTS = 200000;

// Conservative default per-broadcast cost when the caller does not supply a real
// fee. $1/broadcast => the default $2000 window budget bounds a runaway loop at
// ~2000 broadcasts/window while staying far above any sane steady-state rate.
const DEFAULT_EST_SPEND_USD_CENTS = 100;

// label -> SpendGuard, for the per-capability runtime-pause control surface.
const registry = new Map();

function readInt(env, cfg, key, dflt){
    let v = parseInt((env[key] != null ? env[key] : cfg[key] != null ? cfg[key] : String(dflt)), 10);
    return Number.isFinite(v) ? v : dflt;
}

function initPersistenceState(env, cfg, prefix){
    const dataDir = hubConfig.HUB_DATA_DIR || cfg.HUB_DATA_DIR || path.resolve(__dirname, '../../data');
    this.statePath = env[prefix + '_SPEND_STATE_PATH'] || cfg[prefix + '_SPEND_STATE_PATH'] ||
                     path.join(dataDir, 'spend-state', String(this.label).replace(/[^A-Za-z0-9_.-]/g, '_') + '.json');
    this._statePath   = null;
    this._warnedWrite = false;
    // Set the moment a write to the store fails, cleared the moment one succeeds.
    // While set, every pre-send gate refuses: a spend this guard cannot record
    // durably is a spend the next restart will hand the allowance back for.
    this._persistBroken    = false;
    this._lastPersistError = null;
}

class SpendGuard {

    // prefix: env/config key prefix, e.g. 'ORACLE_PUBLISH', 'ATTEST', 'ANCHOR'.
    // cfg:    hub p2pConfig (optional), consulted after process.env.
    // label:  capability label used in log lines and the pause registry key.
    constructor(prefix, cfg, label){
        cfg = cfg || {};
        let env = hubConfig.env();
        this.prefix = prefix;
        this.label  = label || prefix;

        // Gate 2a: legacy per-window broadcast COUNT ceiling (unchanged behavior).
        this.ceiling = new SpendCeiling(prefix, cfg, this.label);
        // Share the same rolling window length for the cost budget.
        this.windowMs = this.ceiling.windowMs;

        // Gate 2b: per-window USD-cents spend budget, hard-clamped at $2000.
        // Default-ON: unset => the $2000 clamp itself (not disabled).
        let cfgCap = readInt(env, cfg, prefix + '_MAX_SPEND_USD_CENTS_PER_WINDOW', HARD_CAP_USD_CENTS);
        if (cfgCap <= 0) cfgCap = HARD_CAP_USD_CENTS;
        this.maxSpendUsdCents = Math.min(cfgCap, HARD_CAP_USD_CENTS);

        this.estSpendUsdCents = readInt(env, cfg, prefix + '_EST_SPEND_USD_CENTS', DEFAULT_EST_SPEND_USD_CENTS);
        if (this.estSpendUsdCents <= 0) this.estSpendUsdCents = DEFAULT_EST_SPEND_USD_CENTS;

        // Cost-weighted broadcast timestamps within the live window: [{t, cost}].
        this._spends = [];

        // Gate 1: wallet balance floor (native coin). Default 0 => only a null
        // (unreadable) or negative balance is blocked unless the site raises it.
        let floor = parseFloat(env[prefix + '_MIN_BALANCE'] != null ? env[prefix + '_MIN_BALANCE']
                    : (cfg[prefix + '_MIN_BALANCE'] != null ? cfg[prefix + '_MIN_BALANCE'] : '0'));
        this.minBalance = (Number.isFinite(floor) && floor >= 0) ? floor : 0;

        // Gate 3: runtime pause. Default not paused (config-default-enabled).
        this.paused      = false;
        this.pauseReason = null;

        // Diagnostics: why spends were skipped, per gate.
        this.blocked = { pause: 0, spend: 0, balance: 0, persist: 0 };

        // Restart persistence: OFF until an effector's start() calls persistTo().
        // Opt-in by CALL rather than by config so constructing a guard
        // is still pure and IO-free - the pure-construction contract every existing
        // call site and test relies on - while a real hub turns it on at boot.
        //
        // WHERE it writes is decided here, as a plain overridable string, in the same
        // env-or-cfg-with-a-data-directory default shape as AttestationRelay.walPath and
        // AttestationPublisher.queuePath. Choosing the path inside persistTo() instead
        // left no handle to override, so every unit test that reached a real start()
        // wrote a durable window into the checkout and inherited it on the next run;
        // at ~$870 an hour of ordinary test runs that is a suite that goes red on a
        // schedule.
        initPersistenceState.call(this, env, cfg, prefix);

        registry.set(this.label, this);
    }

    // ---- Gate 3: per-capability runtime pause ----
    // Takes effect in memory at once, then is written with the window so a restart keeps it; returns
    // whether it is durable (true when persistence is not armed, false when the write failed).
    pause(reason){ this.paused = true; this.pauseReason = reason || 'operator pause'; return this.persist(); }
    resume(){ this.paused = false; this.pauseReason = null; return this.persist(); }
    isPaused(){ return this.paused; }

    // ---- Gate 2b: cost window helpers ----
    prune(now){
        let cutoff = now - this.windowMs;
        while (this._spends.length && this._spends[0].t <= cutoff) this._spends.shift();
    }
    spentInWindow(now){
        now = now || Date.now();
        this.prune(now);
        let sum = 0;
        for (let e of this._spends) sum += e.cost;
        return sum;
    }
    // Normalize a per-broadcast cost to a positive USD-cents integer, defaulting
    // to the configured estimate when the caller supplies nothing usable.
    computeCost(cost){
        let c = Number(cost);
        if (!Number.isFinite(c) || c <= 0) return this.estSpendUsdCents;
        return c;
    }

    // ---- Unified pre-send gate (all three gates) ----
    // opts: { balance?: number|null, cost?: usdCents }
    //   balance omitted (undefined)  => caller has no balance source; floor skipped
    //   balance === null             => balance unreadable => BLOCKED (fail-closed)
    // Returns { ok: boolean, reason: string|null }.
    check(opts){
        opts = opts || {};
        let now = Date.now();

        if (this.paused){
            this.blocked.pause++;
            return { ok: false, reason: this.label + ': effector spend PAUSED (' + (this.pauseReason || '') + '); skipping broadcast' };
        }

        // The store already refused a write, so a spend authorised here could not be
        // recorded. Same fail-closed rule reserve() applies, reached by the sites that
        // use the pure-predicate pair instead.
        if (!this.storeUsable()){
            this.blocked.persist++;
            return { ok: false, reason: this.persistBlockedReason() };
        }

        // A configured floor that never receives a balance is silently inert:
        // the caller wired no balance source, so <PREFIX>_MIN_BALANCE looks
        // protective while doing nothing. Warn once so the dead knob is visible
        // (e.g. FullNodeChallengeRound calls check() with no balance argument).
        if (opts.balance === undefined && this.minBalance > 0 && !this._warnedFloorInert){
            this._warnedFloorInert = true;
            logger.warn(this.label + ': ' + this.prefix +
                '_MIN_BALANCE=' + this.minBalance + ' is configured but check() is called with no balance; ' +
                'the wallet floor is INERT for this effector (no balance source wired).');
        }
        if (opts.balance !== undefined){
            if (opts.balance === null){
                this.blocked.balance++;
                return { ok: false, reason: this.label + ': wallet balance unreadable; skipping broadcast (fail-closed)' };
            }
            if (Number(opts.balance) < this.minBalance){
                this.blocked.balance++;
                return { ok: false, reason: this.label + ': wallet balance ' + opts.balance + ' below floor ' + this.minBalance + '; skipping broadcast (fail-closed)' };
            }
        }

        if (!this.ceiling.allow(now)){
            this.blocked.spend++;
            return { ok: false, reason: this.ceiling.noteBlocked(now) };
        }

        let cost = this.computeCost(opts.cost);
        if (this.spentInWindow(now) + cost > this.maxSpendUsdCents){
            this.blocked.spend++;
            return { ok: false, reason: this.label + ': rolling per-window spend ceiling reached ($' +
                     (this.maxSpendUsdCents / 100).toFixed(2) + '); skipping broadcast, budget frees within the window' };
        }

        return { ok: true, reason: null };
    }

    // Record a broadcast that actually went out (advances BOTH ceilings). No-op
    // for the count ceiling when it is disabled; always tracks USD-cents spend.
    record(cost){
        let now = Date.now();
        this.ceiling.record(now);
        this.prune(now);
        this._spends.push({ t: now, cost: this.computeCost(cost) });
        this.persist();
    }

    // ---- Legacy drop-in shims for former SpendCeiling call sites ----
    // A pure pre-send predicate covering pause + count + cost (no balance; sites
    // that have a balance source gate it separately, or via check()). Folding the
    // pause in here is what makes a runtime pause reach the primary broadcast path.
    allow(cost){
        if (this.paused) return false;
        if (!this.storeUsable()) return false;
        let now = Date.now();
        if (!this.ceiling.allow(now)) return false;
        return this.spentInWindow(now) + this.computeCost(cost) <= this.maxSpendUsdCents;
    }
    // Actionable skip message matching whichever gate tripped.
    noteBlocked(now){
        now = now || Date.now();
        if (this.paused) return this.label + ': effector spend PAUSED (' + (this.pauseReason || '') + ')';
        if (this._persistBroken) return this.persistBlockedReason();
        if (!this.ceiling.allow(now)) return this.ceiling.noteBlocked(now);
        return this.label + ': rolling per-window spend ceiling reached ($' +
               (this.maxSpendUsdCents / 100).toFixed(2) + ')';
    }

    stats(now){
        return {
            paused:                this.paused,
            pauseReason:           this.pauseReason,
            minBalance:            this.minBalance,
            maxSpendUsdCents:      this.maxSpendUsdCents,
            estSpendUsdCents:      this.estSpendUsdCents,
            spentInWindowUsdCents: this.spentInWindow(now),
            hardCapUsdCents:       HARD_CAP_USD_CENTS,
            // An operator needs to see WHY a hub went silent: a broken spend store is
            // a refusal, not a quiet period.
            persistBroken:         !!this._persistBroken,
            persistError:          this._lastPersistError,
            count:                 this.ceiling.stats(now),
            blocked:               Object.assign({}, this.blocked)
        };
    }
}

// Install each part's methods on the prototype non-enumerably, as src/db/index.js does,
// so a moved method stays indistinguishable from one declared in the class above. A
// name already on the prototype throws rather than one part replacing another's method.
function installParts(target, parts) {
    for (const part of parts) {
        const descriptors = {};
        for (const name of Object.keys(part)) {
            if (Object.prototype.hasOwnProperty.call(target, name))
                throw new Error('Duplicate SpendGuard method: ' + name + ' is already on the prototype');
            descriptors[name] = { value: part[name], enumerable: false, writable: true, configurable: true };
        }
        Object.defineProperties(target, descriptors);
    }
}

installParts(SpendGuard.prototype, [reservationMethods, persistenceMethods]);

// ---- Per-capability runtime-pause control surface ----
SpendGuard.registry          = registry;
SpendGuard.HARD_CAP_USD_CENTS = HARD_CAP_USD_CENTS;
SpendGuard.get               = (label) => registry.get(label) || null;
SpendGuard.pauseCapability   = (label, reason) => { let g = registry.get(label); if (g){ g.pause(reason); return true; } return false; };
SpendGuard.resumeCapability  = (label) => { let g = registry.get(label); if (g){ g.resume(); return true; } return false; };
SpendGuard.list              = (now) => Array.from(registry.entries()).map(([label, g]) => Object.assign({ label }, g.stats(now)));
// Test/GC helper: drop an instance from the registry (a fresh guard with the same
// label overwrites its entry anyway; this is only for explicit teardown).
SpendGuard.unregister        = (label) => registry.delete(label);

module.exports = SpendGuard;
