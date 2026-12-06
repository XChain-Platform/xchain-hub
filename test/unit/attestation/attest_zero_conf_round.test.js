'use strict';

// Copyright © 2025–2026 Dankest, LLC
// Based on XChain Platform by Dankest, LLC – https://dankest.llc
//
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// This file is part of XChain Platform. Licensed under the GNU Affero
// General Public License v3.0 or later; see LICENSE.md. A commercial
// license (without AGPL source-disclosure terms) is available -
// contact legal@dankest.llc.
//
// The zero-confirmation flip as AttestationRound sees it (spec §3): the
// effective confirmation count, the poll gate it opens, the round-start line the
// acceptance drill greps, the fetch counters, and the boot ordering assertion.
// Regtest gives the above-height behavior. Mainnet expectations are derived from
// the registry copy so the suite holds before and after its coordinated arming.

const sinon      = require('sinon');
const { expect } = require('chai');
const proxyquire = require('proxyquire');
const EventEmitter = require('events');
const { DB_METHODS } = require('../../helpers/mockHub');

const zcMod = require('../../../src/attestation/attest_zero_conf_gate.js');
const logger = require('../../../src/observability').getLogger();

const MY_PUBKEY = 'aa'.repeat(32);

function makeIdentity(pubkey) {
    return { getPubkeyHex: () => pubkey || MY_PUBKEY };
}

function makePeerManager() {
    let pm = new EventEmitter();
    pm.broadcast  = sinon.stub();
    pm.sendToPeer = sinon.stub();
    return pm;
}

// The AttestationRound.test.js stub shape, plus `network`, which is the input the
// whole flag day keys on and which that file's hub deliberately leaves unset.
function makeHub(overrides) {
    let o   = overrides || {};
    let pm  = makePeerManager();
    let hub = {
        db:                 o.db !== undefined ? o.db : { ...DB_METHODS, doQuery: sinon.stub().resolves([]) },
        p2pConfig:          o.p2pConfig || {},
        network:            o.network,
        getPeerManager:     () => pm,
        getIdentity:        () => makeIdentity(o.pubkey),
        capabilitySnapshot: o.capabilitySnapshot !== undefined ? o.capabilitySnapshot : null,
        resolveBtcIndexerUrl: o.resolveBtcIndexerUrl || sinon.stub().resolves(null),
        btcIndexerHeaders: () => ({})
    };
    hub._peerManager = pm;
    return hub;
}

function makeProviderRegistry(overrides) {
    return Object.assign({
        isKnown:   sinon.stub().returns(true),
        getModule: sinon.stub().returns({ fetch: sinon.stub().resolves({ body: Buffer.from('payload'), meta: '200' }) }),
        getDef:    sinon.stub().returns({ max_response_bytes: 32768 }),
        getAdditionalConfig:  sinon.stub().returns({ approved_models: ['claude-sonnet-4-6'], judge_model: 'claude-haiku-4-5' }),
        getMinStake:          sinon.stub().returns('0'),
        getConsensusStrategy: sinon.stub().returns('byte_equality')
    }, overrides || {});
}

let axiosStub;
let AttestationRound;

function loadModule() {
    axiosStub = { post: sinon.stub() };
    AttestationRound = proxyquire('../../../src/attestation/round', { axios: axiosStub });
}

function makeRegtestRound(dbRows) {
    let validators = [{ pubkey: MY_PUBKEY, weight: '100000', source: 'src1' }];
    let capSS = {
        getSnapshot:       sinon.stub().resolves({ validators: validators }),
        getWeightSnapshot: sinon.stub().resolves({ validators: validators })
    };
    let hub = makeHub({
        network: 'regtest',
        capabilitySnapshot: capSS,
        // Spread first: readFetchCache now calls db.findAttestationFetchCache()
        // instead of issuing SQL inline, and it calls this.doQuery, which stays
        // the own override below, so every dbRows fixture above still drives it.
        db: { ...DB_METHODS, doQuery: sinon.stub().resolves(dbRows || []) }
    });
    let reg = makeProviderRegistry();
    let ar  = new AttestationRound(hub, reg);
    sinon.stub(ar, 'computeResponsibleSet').returns([{ pubkey: MY_PUBKEY, hash: '00' }]);
    return { ar: ar, reg: reg, request: {
        request_id: 'ef'.repeat(32), provider_id: 'http_get', redundancy: 1,
        block_index: 500, action_index: 1, deadline_block: 510,
        payload: 'https://example.com/'
    } };
}

function registerFetchAccountingEdgeTests() {
it('refuses a re-poll of a request this hub already finalized before any provider call (ZC2)', async function () {
        // The request stays pending on the indexer until its callback binds,
        // so it is re-polled once `seen` expires; the ring must refuse it
        // ahead of the fetch, not inside propose() after the money is spent.
        let { ar, reg, request } = makeRegtestRound([]);
        ar.consensus = { isRoundActive: () => false, isFinalized: sinon.stub().returns(true), propose: sinon.stub() };
        let fetchStub = reg.getModule().fetch;
        fetchStub.resetHistory();
        sinon.stub(console, 'log');
        await ar.startRound(request, 500);
        sinon.restore();
        expect(ar.consensus.isFinalized.calledWith(request.request_id), 'the ring was asked about this rid').to.be.true;
        expect(fetchStub.called, 'a finalized request must not reach the provider').to.be.false;
        expect(ar.consensus.propose.called, 'nothing is proposed either').to.be.false;
        // getStats reads the consensus rings too, which this narrow stub does
        // not carry; the counters under test live on the round itself.
        ar.consensus = null;
        expect(ar.getStats().fetch_count).to.equal(0);
        expect(ar.getStats().finalized_skip_count).to.equal(1);
    });

    it('counts a durable-cache reuse instead, and issues no provider call', async function () {
        let { ar, reg, request } = makeRegtestRound([{ status: 'ok', body: Buffer.from('cached'), meta: '200' }]);
        let fetchStub = reg.getModule().fetch;
        fetchStub.resetHistory();
        sinon.stub(console, 'log');
        // readFetchCache swallows a missing/erroring findAttestationFetchCache into
        // a silent cache miss (a warn, then treated as no cache), so a regression that
        // drops the named method back off the double would still look like a pass on
        // the two assertions below (it just pays the provider once more, on a table
        // this test never counts). Pin the warn itself so that regresses loudly.
        let warnStub = sinon.stub(logger, 'warn');
        await ar.startRound(request, 500);
        sinon.restore();
        expect(warnStub.getCalls().some(c => String(c.args[0]).includes('fetch-cache read failed')),
            'the durable-cache read must not have failed and fallen back').to.be.false;
        expect(fetchStub.called, 'a cache hit must not pay the provider').to.be.false;
        expect(ar.getStats().fetch_count).to.equal(0);
        expect(ar.getStats().fetch_cache_hit_count).to.equal(1);
    });
}

function registerFetchAccountingCoreTests() {
it('starts both counters at zero and exposes them', function () {
        let ar = new AttestationRound(makeHub({ network: 'regtest' }), makeProviderRegistry());
        let stats = ar.getStats();
        expect(stats).to.have.property('fetch_count', 0);
        expect(stats).to.have.property('fetch_cache_hit_count', 0);
    });

    it('counts a provider call the hub actually issued', async function () {
        let { ar, reg, request } = makeRegtestRound([]);
        sinon.stub(console, 'log');
        await ar.startRound(request, 500);
        sinon.restore();
        expect(reg.getModule().fetch.called, 'guard: the provider was called').to.be.true;
        expect(ar.getStats().fetch_count).to.equal(1);
        expect(ar.getStats().fetch_cache_hit_count).to.equal(0);
    });
}

function registerZeroConfBootOrderTest() {
it('polls at 3 s by default, which is the floor on how long a request waits', function () {
        let ar = new AttestationRound(makeHub({ network: 'regtest' }), makeProviderRegistry());
        expect(ar.pollMs).to.equal(3000);
        // The seen window must still clear the consensus round timeout: the
        // Math.max floor binds at this cadence, so it is 120000 + 3000.
        expect(ar.retryAfterMs).to.equal(123000);
        expect(ar.retryAfterMs).to.be.above(120000);
    });
}

function registerZeroConfStartSuite() {
describe('the boot ordering assertion (spec §3.2 a)', function () {

        it('throws on a consensus network whose zero-conf height sits below the mirror and widening heights', function () {
            let saved = zcMod.ATTEST_ZERO_CONF_ACTIVATION.testnet;
            zcMod.ATTEST_ZERO_CONF_ACTIVATION.testnet = 1000;   // below both testnet heights
            try {
                let build = () => new AttestationRound(makeHub({ network: 'testnet' }), makeProviderRegistry());
                expect(build).to.throw(/ATTEST zero-conf/);
                try { build(); } catch (e) { expect(e.code).to.equal('ZERO_CONF_ORDERING'); }
            } finally {
                zcMod.ATTEST_ZERO_CONF_ACTIVATION.testnet = saved;
            }
        });

        it('warns instead of throwing on a non-consensus network', function () {
            let saved = zcMod.ATTEST_ZERO_CONF_ACTIVATION.regtest;
            zcMod.ATTEST_ZERO_CONF_ACTIVATION.regtest = -1;     // below regtest's mirror/widening 0
            let warn = sinon.stub(logger, 'warn');
            try {
                new AttestationRound(makeHub({ network: 'regtest' }), makeProviderRegistry());
            } finally {
                zcMod.ATTEST_ZERO_CONF_ACTIVATION.regtest = saved;
                sinon.restore();
            }
            let lines = warn.getCalls().map(c => String(c.args[0]));
            expect(lines.some(l => l.indexOf('ordering violation') !== -1),
                'the regtest violation is reported, not raised').to.be.true;
        });

        it('is silent on a correctly ordered network and on a hub with no network', function () {
            let warn = sinon.stub(logger, 'warn');
            new AttestationRound(makeHub({ network: 'regtest' }), makeProviderRegistry());
            new AttestationRound(makeHub({}), makeProviderRegistry());
            sinon.restore();
            let lines = warn.getCalls().map(c => String(c.args[0]));
            expect(lines.filter(l => l.indexOf('zero-conf') !== -1)).to.have.length(0);
        });
    });
}

function registerZeroConfFetchAccountingSuite() {
describe('getStats fetch accounting', function () {


        registerFetchAccountingCoreTests();

        registerFetchAccountingEdgeTests();
    });
}

function registerZeroConfPollSuite() {
describe('the round-start line (spec §10 ZC1)', function () {

        function makeRegtestRound(reqOverrides) {
            let validators = [{ pubkey: MY_PUBKEY, weight: '100000', source: 'src1' }];
            let capSS = {
                getSnapshot:       sinon.stub().resolves({ validators: validators }),
                getWeightSnapshot: sinon.stub().resolves({ validators: validators })
            };
            let hub = makeHub({ network: 'regtest', capabilitySnapshot: capSS });
            let ar  = new AttestationRound(hub, makeProviderRegistry());
            sinon.stub(ar, 'computeResponsibleSet').returns([{ pubkey: MY_PUBKEY, hash: '00' }]);
            let request = Object.assign({
                request_id:     'cd'.repeat(32),
                provider_id:    'http_get',
                redundancy:     1,
                block_index:    500,
                action_index:   1,
                deadline_block: 510,
                payload:        'https://example.com/'
            }, reqOverrides || {});
            return { ar: ar, request: request };
        }

        it('reports the tip, the effective count and the widen the drill greps for', async function () {
            let { ar, request } = makeRegtestRound();
            let logs = [];
            // The start line is written through the logger now, not bare console.
            sinon.stub(require('../../../src/observability').getLogger(), 'info').callsFake(l => logs.push(String(l)));
            await ar.startRound(request, 500);
            sinon.restore();
            let starting = logs.filter(l => l.indexOf('AttestationRound: starting ') === 0);
            expect(starting.length, 'exactly one start line per started round').to.equal(1);
            expect(starting[0]).to.equal(
                'AttestationRound: starting ' + 'cd'.repeat(32).substring(0, 16) +
                '... tip=500 conf=0 widen=1');
            // The literal ZC1 greps for, spelled out so a reworded line reds here.
            expect(starting[0]).to.contain('tip=500 conf=0 widen=1');
        });

        it('is silent on a hub that is not in the responsible set', async function () {
            let { ar, request } = makeRegtestRound();
            ar.computeResponsibleSet.returns([{ pubkey: 'ff'.repeat(32), hash: '00' }]);
            let logs = [];
            sinon.stub(console, 'log').callsFake(l => logs.push(String(l)));
            sinon.stub(logger, 'warn');
            await ar.startRound(request, 500);
            sinon.restore();
            expect(logs.filter(l => l.indexOf('AttestationRound: starting ') === 0)).to.have.length(0);
        });
    });
}

function registerZeroConfHydrationSuite() {
describe('the poll gate reads confirmationsFor, not this.confirmations', function () {

        function pollWith(network, latestBlock, blockIndex) {
            axiosStub.post.resolves({
                data: { result: { latest_block_index: latestBlock, requests: [
                    { request_id: 'bb'.repeat(32), block_index: blockIndex, action_index: 1 }
                ] } }
            });
            let hub = makeHub({ network: network, resolveBtcIndexerUrl: sinon.stub().resolves('http://idx/rpc') });
            let ar  = new AttestationRound(hub, makeProviderRegistry());
            let spy = sinon.stub(ar, 'startRound').resolves();
            return ar.pollPending().then(() => spy);
        }

        it('admits a regtest request in the very block it was mined in', async function () {
            let spy = await pollWith('regtest', 500, 500);
            expect(spy.calledOnce, 'tip == block_index must start the round').to.be.true;
            expect(spy.firstCall.args[1], 'the tip is handed to the round').to.equal(500);
        });

        it('holds or admits a mainnet request according to the registry height', async function () {
            const threshold = zcMod.ATTEST_ZERO_CONF_ACTIVATION.mainnet;
            const confirmations = threshold !== null && 500 >= threshold ? 0 : 3;
            for (const tip of [500, 502, 503]) {
                const spy = await pollWith('mainnet', tip, 500);
                expect(spy.called, 'tip ' + tip).to.equal(tip >= 500 + confirmations);
            }
        });
    });
}

function registerConfirmationsSuite() {
describe('confirmationsFor()', function () {

        it('is 0 on regtest, which is armed at genesis', function () {
            let ar = new AttestationRound(makeHub({ network: 'regtest' }), makeProviderRegistry());
            expect(ar.confirmations, 'the tunable itself is untouched').to.equal(3);
            expect(ar.confirmationsFor(0)).to.equal(0);
            expect(ar.confirmationsFor(500)).to.equal(0);
        });

        it('follows the mainnet activation height carried by the registry', function () {
            const threshold = zcMod.ATTEST_ZERO_CONF_ACTIVATION.mainnet;
            let ar = new AttestationRound(makeHub({ network: 'mainnet' }), makeProviderRegistry());
            for (const block of [0, 999999999]) {
                const active = threshold !== null && block >= threshold;
                expect(ar.confirmationsFor(block), 'block ' + block).to.equal(active ? 0 : 3);
            }
        });

        it('carries the operator tunable below the height rather than a hard-coded 3', function () {
            let saved = zcMod.ATTEST_ZERO_CONF_ACTIVATION.testnet;
            zcMod.ATTEST_ZERO_CONF_ACTIVATION.testnet = 200000;
            try {
                let ar = new AttestationRound(
                    makeHub({ network: 'testnet', p2pConfig: { ATTESTATION_CONFIRMATIONS: '6' } }),
                    makeProviderRegistry());
                expect(ar.confirmationsFor(500)).to.equal(6);
            } finally {
                zcMod.ATTEST_ZERO_CONF_ACTIVATION.testnet = saved;
            }
        });

        it('flips exactly at the activation height and not one block below it', function () {
            // Drive the boundary on a network whose height is not 0, so "above" and
            // "below" are both reachable. testnet is unratified today, so the map is
            // moved for the duration of this test and restored.
            let saved = zcMod.ATTEST_ZERO_CONF_ACTIVATION.testnet;
            zcMod.ATTEST_ZERO_CONF_ACTIVATION.testnet = 151324;
            try {
                let ar = new AttestationRound(makeHub({ network: 'testnet' }), makeProviderRegistry());
                expect(ar.confirmationsFor(151323), 'one block below').to.equal(3);
                expect(ar.confirmationsFor(151324), 'at the height').to.equal(0);
                expect(ar.confirmationsFor(151325), 'one block above').to.equal(0);
            } finally {
                zcMod.ATTEST_ZERO_CONF_ACTIVATION.testnet = saved;
            }
        });
    });
}

describe('AttestationRound zero-confirmation flip', function () {

    beforeEach(function () {
        loadModule();
    });

    afterEach(function () {
        sinon.restore();
    });

    // ── confirmationsFor ────────────────────────────────────────────────────

    registerConfirmationsSuite();

    // ── the poll gate ───────────────────────────────────────────────────────

    registerZeroConfHydrationSuite();

    // ── the round-start line ────────────────────────────────────────────────

    registerZeroConfPollSuite();

    // ── fetch accounting ────────────────────────────────────────────────────

    registerZeroConfFetchAccountingSuite();

    // ── the boot ordering assertion ─────────────────────────────────────────

    registerZeroConfStartSuite();

    // ── the poll cadence default ────────────────────────────────────────────

    registerZeroConfBootOrderTest();
});
