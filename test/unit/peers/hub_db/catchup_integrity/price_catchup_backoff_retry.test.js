'use strict';

// Copyright © 2025-2026 Dankest, LLC
// SPDX-License-Identifier: AGPL-3.0-or-later

// Prove a price round deferred by this hub's own rate-limit backoff is retried once that window closes,
// without waiting out the retry ladder, and is still verified in full before it is stored.

const sinon = require('sinon');
const { expect } = require('chai');
const { ConsensusInputMonitor, REASONS } = require('../../../../../src/validators/consensus_input_monitor.js');
const { setup, producerRows, walkOf, storedPairs } = require('../helpers/price_round_fixtures.js');
const { PEER } = require('../helpers/peer_catchup_harness.js');

const SECOND = 1000;
// Pin the tick-driven walk times of the default 5 s to 300 s ladder after a connect-driven walk at 0 s.
const LADDER_WALKS_S = [0, 5, 10, 20, 40, 80, 160, 320];

function localSnapshots(env, monitor, ownReadsLimited) {
    const validators = env.validators.map(item => ({ pubkey: item.pubkey, amount: '1' }));
    const read = async () => {
        if (monitor.inBackoff()) return null;
        if (ownReadsLimited()) {
            monitor.recordFailure('getcapabilityvalidators', REASONS.RATE_LIMITED, 'HTTP 429');
            return null;
        }
        monitor.recordSuccess('getcapabilityvalidators');
        return { count: validators.length, validators };
    };
    return { monitor, getSnapshot: read, getWeightSnapshot: read };
}

// Return the walks of the peer feed from cursor 0, stamped in seconds since the connect-driven walk.
function walkTimes(scenario) {
    return scenario.fetches.filter(fetch => fetch.cursor === 0)
        .map(fetch => Math.round((fetch.at - scenario.startedAt) / SECOND));
}

async function restartScenario(options) {
    const opts = options || {};
    const clock = sinon.useFakeTimers({ now: Date.now() });
    const env = setup();
    const monitor = new ConsensusInputMonitor({ random: () => 1, log: () => {} });
    let ownReadsLimited = false;
    env.hub.capabilitySnapshot = localSnapshots(env, monitor, () => ownReadsLimited);
    const rows = [];
    const { catchup, logger } = walkOf(env, rows, 10);
    const fetch = catchup.fetchPage;
    const fetches = [];
    let startedAt = null;
    catchup.fetchPage = async (peer, table, cursor, limit) => {
        fetches.push({ cursor, at: Date.now() });
        if (startedAt !== null && opts.feedFailsAtS && opts.feedFailsAtS((Date.now() - startedAt) / SECOND)) {
            throw new Error('peer feed unavailable');
        }
        return fetch(peer, table, cursor, limit);
    };
    await catchup.start();
    expect(catchup.getStats().caught_up, 'clean first walk').to.equal(true);
    fetches.length = 0;

    rows.push(...producerRows(env, 7, 1, { forged: opts.forged === true }));
    startedAt = Date.now();
    let storm = null;
    if (opts.tip429sForS) {
        monitor.recordFailure('getlatestblock', REASONS.RATE_LIMITED, 'HTTP 429');
        storm = setInterval(() => monitor.recordFailure('getlatestblock', REASONS.RATE_LIMITED, 'HTTP 429'), SECOND);
        setTimeout(() => clearInterval(storm), opts.tip429sForS * SECOND);
    }
    if (opts.ownReadsLimited) ownReadsLimited = true;
    if (opts.indexerDown) env.hub.capabilitySnapshot.getSnapshot = async () => null;
    env.hub.capabilitySnapshot.getWeightSnapshot = env.hub.capabilitySnapshot.getSnapshot;
    catchup.peerManager.emit('peer:connect', PEER);
    await catchup.runningPromise;
    return { clock, env, catchup, logger, monitor, startedAt, fetches, stop: () => { clearInterval(storm); catchup.stop(); } };
}

describe('price catch-up retry after a local rate-limit backoff', function () {
    let scenario = null;
    afterEach(function () {
        if (scenario) scenario.stop();
        scenario = null;
        sinon.restore();
    });

    it('catches up at the next tick once the backoff window closes instead of waiting out the ladder', async function () {
        scenario = await restartScenario({ tip429sForS: 330 });
        const { clock, env, catchup } = scenario;
        expect(catchup.getStats().caught_up, 'left behind by the deferred read').to.equal(false);
        expect(storedPairs(env.db), 'nothing stored unverified').to.deep.equal([]);

        await clock.tickAsync(330 * SECOND);
        expect(catchup.getStats().caught_up, 'still behind while the 429s last').to.equal(false);
        expect(storedPairs(env.db)).to.deep.equal([]);
        expect(walkTimes(scenario), 'no extra walk while the window stays open')
            .to.deep.equal(LADDER_WALKS_S);

        await clock.tickAsync(270 * SECOND);
        expect(catchup.getStats().caught_up, 'caught up within 600 s').to.equal(true);
        expect(storedPairs(env.db)).to.deep.equal(['7|BTC/USD', '7|LTC/USD']);
        const retryAt = walkTimes(scenario).slice(LADDER_WALKS_S.length);
        expect(retryAt).to.have.length(1);
        expect(retryAt[0]).to.be.within(390, 395);
    });

    it('keeps a recorded deferral across a walk that no peer served', async function () {
        scenario = await restartScenario({ tip429sForS: 330, feedFailsAtS: at => at >= 300 && at < 330 });
        const { clock, env, catchup } = scenario;
        await clock.tickAsync(330 * SECOND);
        expect(walkTimes(scenario), 'the 320 s ladder walk was attempted').to.deep.equal(LADDER_WALKS_S);
        expect(catchup.getStats().caught_up).to.equal(false);
        await clock.tickAsync(270 * SECOND);
        expect(catchup.getStats().caught_up, 'caught up within 600 s').to.equal(true);
        expect(storedPairs(env.db)).to.deep.equal(['7|BTC/USD', '7|LTC/USD']);
    });

    it('still refuses a forged round once the backoff window closes', async function () {
        scenario = await restartScenario({ tip429sForS: 330, forged: true });
        const { clock, env, catchup, logger } = scenario;
        expect(catchup.refusals.size(), 'a deferred refusal is not remembered').to.equal(0);
        await clock.tickAsync(600 * SECOND);
        expect(storedPairs(env.db), 'forged round never stored').to.deep.equal([]);
        expect(env.db.setFinalizedPriceSnapshotRound.called).to.equal(false);
        expect(catchup.refusals.size(), 'forged round refused on its merits').to.equal(1);
        expect(logger.warn.calledWithMatch(/refused price_snapshots row .*insufficient quorum/)).to.equal(true);
    });
});

describe('price catch-up early walk bounds after a local rate-limit backoff', function () {
    let scenario = null;
    afterEach(function () {
        if (scenario) scenario.stop();
        scenario = null;
        sinon.restore();
    });

    it('keeps the ladder for a failed read that no local backoff explains', async function () {
        scenario = await restartScenario({ indexerDown: true });
        const { clock, env, catchup } = scenario;
        await clock.tickAsync(600 * SECOND);
        expect(walkTimes(scenario)).to.deep.equal(LADDER_WALKS_S);
        expect(catchup.getStats().caught_up).to.equal(false);
        expect(storedPairs(env.db)).to.deep.equal([]);
    });

    it('adds at most one walk per ladder step while its own reads keep drawing 429s', async function () {
        scenario = await restartScenario({ ownReadsLimited: true });
        const { clock, env, catchup } = scenario;
        await clock.tickAsync(600 * SECOND);
        const times = walkTimes(scenario);
        expect(times).to.include.members(LADDER_WALKS_S);
        expect(times.length).to.be.at.most(2 * LADDER_WALKS_S.length);
        const extra = times.filter(at => !LADDER_WALKS_S.includes(at));
        expect(extra.length, 'an early walk ran after a window closed').to.be.above(0);
        for (let i = 0; i < LADDER_WALKS_S.length; i++) {
            const next = i + 1 < LADDER_WALKS_S.length ? LADDER_WALKS_S[i + 1] : 600;
            expect(extra.filter(at => at > LADDER_WALKS_S[i] && at < next).length,
                'early walks after the ' + LADDER_WALKS_S[i] + ' s step').to.be.at.most(1);
        }
        expect(catchup.getStats().caught_up).to.equal(false);
        expect(storedPairs(env.db)).to.deep.equal([]);
    });

    it('schedules one early walk per deferral even when that walk fails', async function () {
        const clock = sinon.useFakeTimers({ now: Date.now() });
        const { catchup } = walkOf(setup(), [], 10);
        catchup.state.markBehind('price_snapshots');
        catchup.nextRetryAt = Date.now() + 300 * SECOND;
        catchup.backoffMonitor = new ConsensusInputMonitor({ log: () => {} });
        catchup.run = sinon.stub().rejects(new Error('walk failed'));
        for (let i = 0; i < 10; i++) {
            catchup.onRetryTick();
            await clock.tickAsync(5 * SECOND);
        }
        expect(catchup.run.callCount).to.equal(1);
        expect(catchup.run.firstCall.args[0]).to.deep.equal({ onlyBehind: true, early: true });
    });
});
