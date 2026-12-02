'use strict';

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
 * THE ADMISSION MAP'S WIRE CARRIER on the price rail (frontier rows 17 and 14).
 *
 * The canonical carries the map and every builder spells it identically, but bytes only
 * matter if the map ARRIVES. Three things are driven here, all of them on the transport
 * rather than on the encoding:
 *
 *   1. pushpriceround forwards `admit_blocks` into receiveValidatedRound. The handler
 *      destructures an explicit key list, so a key it does not name is dropped in silence:
 *      every pushed round arrived with the map absent and therefore read as a LEGACY round
 *      however it had been signed. The proof is a ROUND TRIP through the real aggregator:
 *      a round signed over the admission-era canonical is accepted when the RPC carries the
 *      map and REFUSED when the identical call omits it.
 *
 *   2. The BATCH rail has no carrier at all, and now fails CLOSED instead of open.
 *      buildPriceBatchPayload serializes {round, timestamp, btc_block_height, pairs} per
 *      round and nothing else, so an admission map cannot ride a batch and could not be
 *      verified against a signature if it did. Before this row an admission-era batch
 *      VERIFIED and stored its rounds as legacy rows, silently, above the very activation
 *      meant to bind them by height.
 *
 *   3. oracle_prices.admit_block is populated from the hub's own ingest (row 14), and its
 *      failure value is NULL and never 0.
 *
 * THE SUITE ARMS ITSELF, on the pattern priceV0CanonicalAdmission.test.js established: the
 * activation resolver freezes at require time, so setting the variable afterwards arms
 * nothing and every admission case would report PENDING. Both eras are driven here.
 ********************************************************************/

const assert        = require('assert');
const crypto        = require('crypto');
const sinon         = require('sinon');
const { expect }    = require('chai');
const proxyquire    = require('proxyquire').noPreserveCache();
const { createMockHub } = require('../../../helpers/mockHub');
const { waitUntil }     = require('../../../helpers/waitUntil');
const { DB_METHODS } = require('../../../helpers/mockHub.js');

// The regtest activation this suite arms. Keyed on the ROUND's own BTC anchor for the
// signed rails, and on the PUBLISHING chain's own tip for the unsigned oracle rail, so one
// armed process drives both eras of both.
const ADMIT_AT  = 799000;
const LEGACY_AT = ADMIT_AT - 1;
const NETWORK   = 'regtest';

// Every module that closes over the activation. PriceAggregator reads it twice (through the
// hub's admission seam and directly, for the coin-keyed producer predicate), so all three
// have to be purged together or the class keeps an inert copy.
const ARMED_MODULES = [
    '../../../../src/consensus/gates/mirror_admission_gate.js',
    '../../../../src/lib/admission_height.js',
    '../../../../src/oracle/price_aggregator.js',
    '../../../../src/oracle/batch_signer.js',
    '../../../../src/oracle/publisher.js',
    '../../../../src/oracle/consensus.js'
];

let armed = null;

function armTwins(atHeight) {
    const paths    = ARMED_MODULES.map(m => require.resolve(m));
    const saved    = paths.map(p => [p, require.cache[p]]);
    const savedEnv = process.env.XC_MIRROR_ADMISSION_ACTIVATION;
    for (const p of paths) delete require.cache[p];
    process.env.XC_MIRROR_ADMISSION_ACTIVATION = String(atHeight === undefined ? ADMIT_AT : atHeight);

    const PriceAggregator  = require('../../../../src/oracle/price_aggregator.js');
    const OracleBatchSigner = require('../../../../src/oracle/batch_signer.js');
    const OraclePublisher  = require('../../../../src/oracle/publisher.js');
    const OracleConsensus  = require('../../../../src/oracle/consensus.js');
    const act              = require('../../../../src/consensus/gates/mirror_admission_gate.js');

    // Put the process back exactly as it was found; the classes captured above keep the
    // armed modules they closed over, so arming is scoped to this file.
    function restore() {
        for (const [p, mod] of saved) {
            if (mod === undefined) delete require.cache[p]; else require.cache[p] = mod;
        }
        if (savedEnv === undefined) delete process.env.XC_MIRROR_ADMISSION_ACTIVATION;
        else process.env.XC_MIRROR_ADMISSION_ACTIVATION = savedEnv;
    }
    return { act, PriceAggregator, OracleBatchSigner, OraclePublisher, OracleConsensus, restore };
}

// ---------------------------------------------------------------------------
// api.js under proxyquire, so the RPC handler itself is driven rather than a
// re-implementation of it. Pattern lifted verbatim from pushPriceBatch.test.js.
// ---------------------------------------------------------------------------
async function bootApi(hubOverrides) {
    const mockApp = {
        use: sinon.stub(), get: sinon.stub(), post: sinon.stub(), set: sinon.stub(),
        listen: sinon.stub().callsFake((port, host, cb) => { if (cb) cb(); })
    };
    const mockServer = {
        listen: sinon.stub().callsFake((port, host, cb) => { if (cb) cb(); }),
        on: sinon.stub()
    };
    const mockExpress = sinon.stub().returns(mockApp);
    mockExpress.json  = sinon.stub().returns(function expressJson() {});

    const mockHub = new Proxy(Object.assign({}, hubOverrides), {
        get: (target, prop) => {
            if (!(prop in target)) target[prop] = sinon.stub().callsFake(async () => ({}));
            return target[prop];
        }
    });

    let capturedController = null;
    const mockJsonRouter = sinon.stub().callsFake((opts) => {
        capturedController = opts.methods;
        return function routerMw() {};
    });

    const saved = {};
    for (const k of ['HUB_API_KEY', 'HUB_REORG_API_KEY', 'HUB_SENSITIVE_READ_AUTH', 'HUB_ALLOW_UNAUTHENTICATED',
                     'HUB_DB_HOST', 'HUB_DB_PORT', 'HUB_DB_NAME', 'HUB_DB_USER', 'HUB_DB_PASS',
                     'HUB_PORT', 'P2P_VALIDATOR_ADDR']) {
        saved[k] = process.env[k];
        delete process.env[k];
    }
    Object.assign(process.env, {
        HUB_ALLOW_UNAUTHENTICATED: 'true',
        HUB_DB_HOST: 'localhost', HUB_DB_PORT: '3306', HUB_DB_NAME: 'testdb',
        HUB_DB_USER: 'root', HUB_DB_PASS: 'pass', HUB_PORT: '9999'
    });
    try {
        proxyquire('../../../../src/api', {
            'dotenv': { config: sinon.stub() },
            'express': mockExpress,
            'helmet': sinon.stub().returns(function helmetMw() {}),
            'cors': sinon.stub().returns(function corsMw() {}),
            'express-rate-limit': sinon.stub().returns(function rateLimitMw() {}),
            'express-json-rpc-router': mockJsonRouter,
            'http': { createServer: sinon.stub().returns(mockServer) },
            'ws': { Server: sinon.stub().returns({ on: sinon.stub() }) },
            'geoip-lite': { lookup: sinon.stub().returns(null) },
            './XChainHub': function () { return mockHub; }
        });
    } finally {
        for (const [k, v] of Object.entries(saved)) {
            if (v === undefined) delete process.env[k]; else process.env[k] = v;
        }
    }
    await waitUntil(() => mockServer.listen.called, { label: 'api.js boot to reach server.listen' });
    expect(capturedController, 'jsonRpcController not captured').to.not.equal(null);
    return capturedController;
}

// Four ed25519 validators, and a price-capability snapshot that answers in both the count
// and the weight shape: regtest runs stake-weighted, so a suite stubbing only one of them
// never reaches the canonical at all.
function validators(n) {
    return [...Array(n)].map(() => {
        const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
        return {
            pubkey: publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('hex'),
            sign:   (payload) => crypto.sign(null, Buffer.from(payload, 'utf8'), privateKey).toString('hex')
        };
    });
}

function snapshotFor(V) {
    return {
        getSnapshot: sinon.stub().resolves({
            capability: 'price', blockIndex: 800000, count: V.length,
            validators: V.map(v => ({ pubkey: v.pubkey, amount: '100000.00000000' }))
        }),
        getWeightSnapshot: sinon.stub().resolves({
            capability: 'price', blockIndex: 800000, count: V.length, sourceCount: V.length,
            validators: V.map((v, i) => ({ pubkey: v.pubkey, source: 'src-' + i, weight: '50' }))
        })
    };
}



        // INSERT column order: source_address, source_chain, coin, tick, fiat, value, fee,
        // memo, block_time, effective_at, action_index, push_generation, admit_block.
        const ADMIT_BLOCK = 12;


        const V1 = {
            source_address: 'addr1', coin: 'BTC', tick: 'GOLD', fiat: 'USD',
            value: '1.23', block_time: 1700000000, action_index: 7
        };


        function aggWithTip(network, tip) {
            const hub = createMockHub({ network });
            if (tip !== 'no-resolver')
                hub.resolveAdmissionTip = sinon.stub().resolves(tip);
            const agg = new armed.PriceAggregator(hub);
            let insertArgs = null;
            hub.db.doQuery.callsFake(async (sql, params) => {
                if (/^INSERT INTO oracle_prices/.test(sql)) { insertArgs = params; return {}; }
                return [];
            });
            return { agg, hub, insert: () => insertArgs };
        }



            let zeroArmed = null;


            function aggAt(tip) {
                const hub = createMockHub({ network: NETWORK });
                hub.resolveAdmissionTip = sinon.stub().resolves(tip);
                const agg = new zeroArmed.PriceAggregator(hub);
                let insertArgs = null;
                hub.db.doQuery.callsFake(async (sql, params) => {
                    if (/^INSERT INTO oracle_prices/.test(sql)) { insertArgs = params; return {}; }
                    return [];
                });
                return { agg, insert: () => insertArgs };
            }

function registerTheAdmissionMapOnThe1Hooks() {

    before(function () { armed = armTwins(); });
    after(function () { if (armed) armed.restore(); armed = null; });
    afterEach(function () { sinon.restore(); });
}

function registerArmedAtHeight0Where3Hooks() {
            before(function () { zeroArmed = armTwins(0); });
            after(function () { if (zeroArmed) zeroArmed.restore(); zeroArmed = null; });
}

function registerOraclePricesAdmitBlockStamped2Tests1() {

        it('stamps tip + the oracle margin of 1 block, on the PUBLISHING chain', async function () {
            const t = aggWithTip(NETWORK, 799010);
            const events = [];
            t.agg.on('row:inserted', e => events.push(e));

            const result = await t.agg.receiveOraclePrice('LTC', V1);
            expect(result).to.deep.equal({ accepted: true });
            // The tip was read for LTC, the row's own source_chain, not for BTC.
            expect(t.hub.resolveAdmissionTip.calledOnceWithExactly('LTC')).to.equal(true);
            expect(t.insert()[ADMIT_BLOCK]).to.equal(799011);
            expect(events[0].row.admit_block).to.equal(799011,
                'the broadcast row must carry the same height the INSERT stored');
        });
}

function registerOraclePricesAdmitBlockStamped2Tests2() {

        it('leaves NULL, never 0, when the hub has no fresh tip for the chain', async function () {
            const t = aggWithTip(NETWORK, null);
            const result = await t.agg.receiveOraclePrice('LTC', V1);
            expect(result).to.deep.equal({ accepted: true });   // the row still lands
            expect(t.insert()[ADMIT_BLOCK]).to.equal(null);
        });

        it('leaves NULL when the tip read throws', async function () {
            const t = aggWithTip(NETWORK, null);
            t.hub.resolveAdmissionTip = sinon.stub().rejects(new Error('indexer down'));
            await t.agg.receiveOraclePrice('LTC', V1);
            expect(t.insert()[ADMIT_BLOCK]).to.equal(null);
        });

        it('leaves NULL when the hub carries no admission resolver at all', async function () {
            const t = aggWithTip(NETWORK, 'no-resolver');
            await t.agg.receiveOraclePrice('LTC', V1);
            expect(t.insert()[ADMIT_BLOCK]).to.equal(null);
        });

        it('leaves NULL BELOW the activation even with a perfectly fresh tip', async function () {
            const t = aggWithTip(NETWORK, LEGACY_AT);
            await t.agg.receiveOraclePrice('LTC', V1);
            expect(t.insert()[ADMIT_BLOCK]).to.equal(null,
                'a row below the activation must be byte-identical to today\'s row');
        });

        it('leaves NULL on an unknown network whose activation is inert, at any height', async function () {
            const t = aggWithTip('devnet', ADMIT_AT + 1000000);
            await t.agg.receiveOraclePrice('LTC', V1);
            expect(t.insert()[ADMIT_BLOCK]).to.equal(null);
        });

        it('leaves NULL when the row names no source chain to verify a height against', async function () {
            const t = aggWithTip(NETWORK, 799010);
            await t.agg.receiveOraclePrice('', V1);
            expect(t.insert()[ADMIT_BLOCK]).to.equal(null);
            expect(t.hub.resolveAdmissionTip.called).to.equal(false);
        });

        it('guards the stamp with the same generation rule as every other column', async function () {
            const t = aggWithTip(NETWORK, 799010);
            await t.agg.receiveOraclePrice('LTC', V1);
            const sql = t.hub.db.doQuery.getCalls()
                .find(c => /^INSERT INTO oracle_prices/.test(c.args[0])).args[0];
            expect(sql).to.match(
                /admit_block\s+= IF\(VALUES\(push_generation\) > push_generation, VALUES\(admit_block\), admit_block\)/);
            // Assigned BEFORE push_generation, or its own IF would read the NEW generation
            // and every stale replay would win.
            expect(sql.indexOf('admit_block    = IF'))
                .to.be.below(sql.indexOf('push_generation = GREATEST'));
        });

}

function registerArmedAtHeight0Where3Tests9() {

            it('stamps a tip of 0 as height 1', async function () {
                const t = aggAt(0);
                await t.agg.receiveOraclePrice('LTC', V1);
                expect(t.insert()[ADMIT_BLOCK]).to.equal(1);
            });

            it('stamps NOTHING for an absent tip at the same arming', async function () {
                const t = aggAt(null);
                await t.agg.receiveOraclePrice('LTC', V1);
                expect(t.insert()[ADMIT_BLOCK]).to.equal(null,
                    'an absent tip was coerced to height 0 and stamped');
            });

}

describe('the admission map on the price wire (rows 17 and 14)', function () {
    registerTheAdmissionMapOnThe1Hooks();



    // -----------------------------------------------------------------------
    // 3. row 14: oracle_prices.admit_block from the hub's own ingest
    // -----------------------------------------------------------------------
    describe('oracle_prices.admit_block, stamped from the hub\'s own ingest (row 14)', function () {
        registerOraclePricesAdmitBlockStamped2Tests1();



        // A TIP OF ZERO IS NOT A MISSING TIP, and this is the one case that separates them,
        // so it needs the gate armed at height 0 rather than at 799000. The trap the whole
        // rail is written against: Number(null) and Number('') are both 0, so a coercing
        // guard reads an ABSENT tip as height 0 and stamps 0 + margin, a row admissible at a
        // block every live chain passed years ago. Driven both ways under one arming.
        describe('armed at height 0, where a tip of 0 is inside the era', function () {
            registerArmedAtHeight0Where3Hooks();
            registerArmedAtHeight0Where3Tests9();
        });
        registerOraclePricesAdmitBlockStamped2Tests2();
    });
});
