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
 *********************************************************************/

'use strict';

const { expect } = require('chai');
const sinon = require('sinon');
const axios = require('axios');
const { buildSystemRpc } = require('../../../../src/api/rpc/system.js');
const CapabilitySnapshot = require('../../../../src/validators/capability_snapshot.js');

const ANCHOR = 100;
const MIN_STAKE = '100';

function healthHarness(ageS, options = {}) {
    const threshold = { value: options.minStake || MIN_STAKE };
    const hub = {
        network: 'regtest',
        oracle: {
            currentBtcBlockHeight: ANCHOR,
            chainTipFallbackActive: options.roundNumberAnchor === true
        },
        capabilityRegistry: { getMinStake: () => threshold.value },
        db: {
            circuitState: 'closed',
            getDatabaseLivenessProbe: async () => true,
            getPriceSnapshotsFinalizedAgeSeconds: async () => options.noFinalizedRow
                ? [{ age_s: null }] : [{ age_s: ageS }]
        }
    };
    const snapshots = new CapabilitySnapshot(hub);
    const getWeightSnapshot = sinon.stub(snapshots, 'getWeightSnapshot')
        .rejects(new Error('health must not make a live read'));
    hub.capabilitySnapshot = snapshots;
    const rpc = buildSystemRpc({
        hub,
        hubConfig: { ORACLE_STALENESS_THRESHOLD_S: 10 },
        p2pConfig: {},
        configFetchCounters: { served: 0, errors: 0 },
        DB_PROBE_TIMEOUT_MS: 2000,
        COIN_CONSENSUS_HASHES: {}
    });
    const res = { status: sinon.spy(function () { return this; }) };
    return { hub, snapshots, threshold, getWeightSnapshot, res, run: () => rpc.health({}, { res }) };
}

function recordPriceObservation(probe, validators, options = {}) {
    const anchor = options.anchor === undefined ? ANCHOR : options.anchor;
    const buried = probe.snapshots.buriedBlockIndex(anchor);
    const snapshot = { capability: 'price', blockIndex: buried, validators };
    return probe.snapshots.recordWeightSnapshot(
        'price', buried, options.minStake || MIN_STAKE, snapshot,
        options.recordedAt === undefined ? Date.now() : options.recordedAt
    );
}

function spyOnHealthReadEffects(probe) {
    return {
        cacheSet: sinon.spy(probe.snapshots.cache, 'set'),
        cachedRead: sinon.spy(probe.snapshots, 'getCachedWeightSnapshot'),
        monitorSuccess: sinon.spy(probe.snapshots.monitor, 'recordSuccess'),
        monitorFailure: sinon.spy(probe.snapshots.monitor, 'recordFailure')
    };
}

async function expectStaleForObservation(options) {
    const probe = healthHarness(11);
    recordPriceObservation(probe, [], options);
    const body = await probe.run();
    expect(body.oracle_state).to.equal('stale');
    expect(body.status).to.equal('degraded');
}

describe('hub health oracle state', function () {
    let clock;

    beforeEach(function () {
        clock = sinon.useFakeTimers({ now: 2_000_000 });
    });

    afterEach(function () {
        clock.restore();
    });

    it('keeps no staked validators after the ordinary cache TTL expires', async function () {
        const probe = healthHarness(11);
        recordPriceObservation(probe, []);
        const buried = probe.snapshots.buriedBlockIndex(ANCHOR);
        const cacheKey = 'w:regtest:price:' + buried + ':' + MIN_STAKE;
        probe.snapshots.cache.set(cacheKey, { validators: [], expiresAt: Date.now() + 60_000 });
        clock.tick(61_000);
        expect(probe.snapshots.cache.get(cacheKey).expiresAt).to.be.below(Date.now());
        const effects = spyOnHealthReadEffects(probe);
        const body = await probe.run();

        expect(body.oracle_state).to.equal('no_staked_validators');
        expect(body.status).to.equal('degraded');
        expect(probe.res.status.calledOnceWithExactly(503)).to.equal(true);
        expect(effects.cachedRead.calledOnce).to.equal(true);
        expect(effects.cacheSet.called).to.equal(false);
        expect(effects.monitorSuccess.called).to.equal(false);
        expect(effects.monitorFailure.called).to.equal(false);
        expect(probe.getWeightSnapshot.called).to.equal(false);
    });

    it('reads distant and old empty observations as stale', async function () {
        await expectStaleForObservation({ anchor: ANCHOR - 20 });
        await expectStaleForObservation({ recordedAt: Date.now() - 1_300_000 });
    });

    it('accepts a recent observation at a nearby buried anchor', async function () {
        const probe = healthHarness(11);
        recordPriceObservation(probe, [], { anchor: ANCHOR - 1 });
        clock.tick(61_000);
        const body = await probe.run();

        expect(body.oracle_state).to.equal('no_staked_validators');
    });
});

describe('hub health oracle observation classification', function () {
    it('does not let a prior min stake snapshot classify the current threshold', async function () {
        const probe = healthHarness(11);
        recordPriceObservation(probe, [], { minStake: MIN_STAKE });
        probe.threshold.value = '200';
        const body = await probe.run();

        expect(body.oracle_state).to.equal('stale');
    });

    it('does not throw or retain a malformed recorded snapshot', function () {
        const probe = healthHarness(11);
        const malformed = new Proxy({}, { get() { throw new Error('malformed'); } });

        expect(() => recordPriceObservation(probe, null)).to.not.throw();
        expect(() => probe.snapshots.recordWeightSnapshot(
            'price', ANCHOR, MIN_STAKE, malformed, Date.now()
        )).to.not.throw();
        expect(probe.snapshots.getCachedWeightSnapshot('price', ANCHOR, 1_200_000, 2)).to.equal(null);
    });

    it('keeps stale rounds degraded when the observation has validators', async function () {
        const probe = healthHarness(11);
        recordPriceObservation(probe, [{ pubkey: '02aa', source: 'stake-1', weight: '1' }]);
        const body = await probe.run();

        expect(body.oracle_stale).to.equal(true);
        expect(body.oracle_state).to.equal('stale');
        expect(body.status).to.equal('degraded');
        expect(probe.res.status.calledOnceWithExactly(503)).to.equal(true);
        expect(probe.getWeightSnapshot.called).to.equal(false);
    });

    it('does not mistake an unavailable observation for an empty set', async function () {
        const probe = healthHarness(11);
        const body = await probe.run();

        expect(body.oracle_stale).to.equal(true);
        expect(body.oracle_state).to.equal('stale');
        expect(body.status).to.equal('degraded');
        expect(probe.res.status.calledOnceWithExactly(503)).to.equal(true);
        expect(probe.getWeightSnapshot.called).to.equal(false);
    });
});

describe('hub health oracle snapshot read guards', function () {
    it('skips the observation lookup for a round-number anchor', async function () {
        const probe = healthHarness(11, { roundNumberAnchor: true });
        const cachedRead = sinon.spy(probe.snapshots, 'getCachedWeightSnapshot');
        recordPriceObservation(probe, []);
        const body = await probe.run();

        expect(body.oracle_state).to.equal('stale');
        expect(body.status).to.equal('degraded');
        expect(cachedRead.called).to.equal(false);
        expect(probe.getWeightSnapshot.called).to.equal(false);
    });

    it('leaves oracle state unset before any finalized row exists', async function () {
        const probe = healthHarness(null, { noFinalizedRow: true });
        const cachedRead = sinon.spy(probe.snapshots, 'getCachedWeightSnapshot');
        recordPriceObservation(probe, []);
        const body = await probe.run();

        expect(body.oracle_stale).to.equal(false);
        expect(body.oracle_state).to.equal(null);
        expect(cachedRead.called).to.equal(false);
        expect(probe.getWeightSnapshot.called).to.equal(false);
    });

    it('reports recent finalized rounds as fresh without an observation lookup', async function () {
        const probe = healthHarness(9);
        const cachedRead = sinon.spy(probe.snapshots, 'getCachedWeightSnapshot');
        recordPriceObservation(probe, []);
        const body = await probe.run();

        expect(body.oracle_stale).to.equal(false);
        expect(body.oracle_state).to.equal('fresh');
        expect(body.status).to.equal('healthy');
        expect(probe.res.status.called).to.equal(false);
        expect(cachedRead.called).to.equal(false);
        expect(probe.getWeightSnapshot.called).to.equal(false);
    });
});

describe('hub health oracle observation recording', function () {
    it('classifies an empty set recorded by the real consensus snapshot read', async function () {
        const recordingClock = sinon.useFakeTimers({ now: 2_000_000 });
        const probe = healthHarness(11);
        probe.getWeightSnapshot.restore();
        probe.hub.resolveBtcIndexerUrl = async () => 'indexer-url';
        probe.hub.btcIndexerHeaders = () => ({});
        const getWeightSnapshot = sinon.spy(probe.snapshots, 'getWeightSnapshot');
        const buried = probe.snapshots.buriedBlockIndex(ANCHOR);
        const post = sinon.stub(axios, 'post').resolves({ data: { result: {
            capability: 'price', block_index: buried, count: 0, source_count: 0, validators: []
        } } });

        try {
            const snapshot = await probe.snapshots.getWeightSnapshot('price', ANCHOR);
            expect(snapshot.validators).to.deep.equal([]);
            recordingClock.tick(61_000);
            const body = await probe.run();

            expect(body.oracle_state).to.equal('no_staked_validators');
            expect(body.oracle_stale).to.equal(true);
            expect(body.status).to.equal('degraded');
            expect(probe.res.status.calledOnceWithExactly(503)).to.equal(true);
            expect(getWeightSnapshot.calledOnceWithExactly('price', ANCHOR)).to.equal(true);
            expect(post.calledOnce).to.equal(true);
        } finally {
            post.restore();
            recordingClock.restore();
        }
    });

    it('cannot throw through a successful consensus snapshot read', async function () {
        const hub = {
            network: 'regtest',
            capabilityRegistry: { getMinStake: () => MIN_STAKE },
            resolveBtcIndexerUrl: async () => 'indexer-url',
            btcIndexerHeaders: () => ({})
        };
        const snapshots = new CapabilitySnapshot(hub);
        const buried = snapshots.buriedBlockIndex(ANCHOR);
        sinon.stub(snapshots, 'recordWeightSnapshot').throws(new Error('observation failed'));
        const post = sinon.stub(axios, 'post').resolves({ data: { result: {
            capability: 'price', block_index: buried, count: 0, source_count: 0, validators: []
        } } });

        try {
            const snapshot = await snapshots.getWeightSnapshot('price', ANCHOR);
            expect(snapshot.validators).to.deep.equal([]);
        } finally {
            post.restore();
        }
    });
});
