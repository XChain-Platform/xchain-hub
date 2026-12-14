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
// price_snapshots.batch_block_time under stamp admission. Below the stamp admission activation the
// ingest keeps its existing landing clock rule. At or above it, judged on the batch's
// signed BTC anchor, only a coin in the network's price_fee_batch_landed_activation set
// stamps one; a batch on a coin outside it stores its rounds with 0 and leaves every held
// clock as it is.
//
// The ingest runs on the real PriceAggregator over a stateful price_snapshots table
// that applies the statements the db layer sends: the INSERT with its duplicate-key
// clock rule, the stamp UPDATE and the reads that follow them.

const crypto            = require('crypto');
const sinon             = require('sinon');
const { expect }        = require('chai');
const PriceAggregator   = require('../../../../../../src/oracle/price_aggregator');
const gateRegistry      = require('../../../../../../src/consensus/gate_registry');
const { createMockHub } = require('../../../../../helpers/mockHub');
const { decodePriceInsert } = require('../../../../../helpers/prices/inserted_round_rows.js');
const { admitsBatchStamp } = require('../../../../../../src/oracle/price_batch_stamp_admission.js');

const STAMP_KEY = 'oracle/price_batch_stamp_admission.PRICE_BATCH_STAMP_ADMISSION_ACTIVATION';

function makeValidator() {
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
    const pubkey = publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('hex');
    return { pubkey, sign: p => crypto.sign(null, Buffer.from(p, 'utf8'), privateKey).toString('hex') };
}

const V = [makeValidator(), makeValidator(), makeValidator(), makeValidator()];
const FIRST = 200, LAST = 201;
const ANCHOR = 799101;
const DOGE_CLOCK = 1700009000, OTHER_CLOCK = 1700008000;
const LANDED_CLOCK_RULE = 'batch_block_time = IF(batch_block_time = 0 OR VALUES(batch_block_time) < batch_block_time';

let hub, agg, table, events;

function rounds(anchor, pairNames) {
    return [0, 1].map(i => ({ round: FIRST + i, timestamp: 1700000000 + i * 600, btc_block_height: anchor - 1 + i,
        pairs: (pairNames || ['BTC/USD']).map((pair, j) => ({ pair, price: String(50000 + i + j) })) }));
}

function batch(blockTime, blockIndex, opts = {}) {
    const anchor = opts.anchor || ANCHOR;
    const rs = rounds(anchor, opts.pairs);
    const payload = agg.buildPriceBatchPayload(FIRST, LAST, anchor,
        rs.map(r => ({ round: r.round, timestamp: r.timestamp, btcBlockHeight: r.btc_block_height, pairs: r.pairs })));
    return { first_round: FIRST, last_round: LAST, btc_block_height: anchor, rounds: rs,
        block_time: blockTime, action_index: opts.action || 91, block_index: blockIndex,
        push_generation: opts.generation || 0,
        sigs: V.slice(0, 3).map(v => ({ pubkey: v.pubkey, sig: v.sign(payload) })) };
}

function keyOf(round, pair) { return round + '|' + pair; }

// Apply an INSERT ... ON DUPLICATE KEY UPDATE the way MariaDB would for the columns this
// suite reads: a new key stores the row, a held key moves the landing metadata and takes
// the clock only through the landed rule the statement holds.
function applyInsert(sql, params) {
    const landedRule = sql.includes(LANDED_CLOCK_RULE);
    for (const row of decodePriceInsert(sql, params)) {
        const key = keyOf(row.round_number, row.coin_pair);
        const held = table.get(key);
        if (!held) { table.set(key, Object.assign({}, row)); continue; }
        for (const column of ['source_chain', 'reference_chain', 'reference_block', 'source_action_index',
            'push_generation', 'consensus_proof']) held[column] = row[column];
        if (landedRule && (held.batch_block_time === 0 || row.batch_block_time < held.batch_block_time))
            held.batch_block_time = row.batch_block_time;
    }
}

function statefulDb() {
    table = new Map();
    hub.db.findPriceSnapshotRowsForRounds = async rs => [...table.values()]
        .filter(row => rs.includes(row.round_number)).map(row => Object.assign({}, row));
    hub.db.findPriceSnapshotsForRound = async round => [...table.values()]
        .filter(row => row.round_number === round).map(row => Object.assign({}, row));
    hub.db.doQuery.callsFake(async (sql, params) => {
        if (/^INSERT INTO price_snapshots/.test(sql.trim())) { applyInsert(sql, params); return {}; }
        if (/^UPDATE price_snapshots SET batch_block_time = \? WHERE round_number = \?/.test(sql)) {
            for (const row of table.values()) {
                if (row.round_number === params[1] && row.status !== 'skipped' &&
                    (row.batch_block_time === 0 || row.batch_block_time > params[2])) row.batch_block_time = params[0];
            }
            return {};
        }
        if (/^SELECT round_number, coin_pair/.test(sql)) {
            return [...table.values()].filter(row => row.round_number === params[0] && row.batch_block_time === params[1])
                .map(row => Object.assign({}, row));
        }
        return [];
    });
}

function setup(network) {
    hub = createMockHub({ network });
    agg = new PriceAggregator(hub);
    hub.capabilitySnapshot = { getSnapshot: sinon.stub().resolves({ capability: 'price', blockIndex: 1,
        count: V.length, validators: V.map(v => ({ pubkey: v.pubkey, amount: '100000.00000000' })) }) };
    hub.oraclePublisher = { noteBatchLanded: sinon.stub().returns(0) };
    events = [];
    agg.on('row:inserted', e => events.push(e));
    statefulDb();
}

function stampOf(round) { return table.get(keyOf(round, 'BTC/USD')).batch_block_time; }

function allStamps() { return [...table.values()].map(row => [row.round_number, row.coin_pair, row.batch_block_time]).sort(); }

// Arm the stamp row at `height` on mainnet for this test only; every other key reads the registry.
function armMainnetAt(height) {
    const real = gateRegistry.activeAt;
    sinon.stub(gateRegistry, 'activeAt').callsFake((key, network, coin, h, time) =>
        key === STAMP_KEY && network === 'mainnet' ? h >= height : real(key, network, coin, h, time));
}

function belowTheActivation() {
    beforeEach(function () { setup('mainnet'); });

    for (const chain of ['LTC', 'BTC']) {
        it('a ' + chain + ' landing after the DOGE landing keeps the existing landing clock rule', async function () {
            expect((await agg.receiveValidatedBatch('DOGE', batch(DOGE_CLOCK, 6600000))).accepted).to.equal(true);
            expect(stampOf(FIRST)).to.equal(DOGE_CLOCK);
            const other = await agg.receiveValidatedBatch(chain, batch(OTHER_CLOCK, 3300000));
            expect(other.accepted).to.equal(true);
            expect([stampOf(FIRST), stampOf(LAST)]).to.deep.equal([OTHER_CLOCK, OTHER_CLOCK]);
            expect(events.filter(e => e.row.batch_block_time === OTHER_CLOCK)).to.have.length(2);
        });
    }

    it('sends the landed INSERT with the batch clock and notes the window to the publisher', async function () {
        await agg.receiveValidatedBatch('LTC', batch(OTHER_CLOCK, 3300000));
        const inserts = hub.db.doQuery.getCalls().filter(c => /^INSERT INTO price_snapshots/.test(c.args[0].trim()));
        expect(inserts).to.have.length(2);
        for (const call of inserts) {
            expect(call.args[0]).to.include(LANDED_CLOCK_RULE);
            expect(decodePriceInsert(call.args[0], call.args[1])[0].batch_block_time).to.equal(OTHER_CLOCK);
        }
        expect([stampOf(FIRST), stampOf(LAST)]).to.deep.equal([OTHER_CLOCK, OTHER_CLOCK]);
        expect(hub.oraclePublisher.noteBatchLanded.calledOnceWith(FIRST, LAST)).to.equal(true);
    });
}

function theCommittedRow() {
    it('admits every coin on mainnet and testnet, and only DOGE on regtest from 0', function () {
        const height = 10 * 1000 * 1000;
        for (const network of ['mainnet', 'testnet'])
            for (const chain of ['BTC', 'LTC', 'DOGE']) expect(admitsBatchStamp(network, chain, height)).to.equal(true);
        expect(['BTC', 'LTC', 'DOGE'].map(chain => admitsBatchStamp('regtest', chain, 0))).to.deep.equal([false, false, true]);
        expect(admitsBatchStamp(undefined, 'BTC', height)).to.equal(true);
    });

    it('asks the stamp row with the BTC coin at the batch anchor', function () {
        const activeAt = sinon.spy(gateRegistry, 'activeAt');
        admitsBatchStamp('mainnet', 'LTC', ANCHOR);
        expect(activeAt.calledWithExactly(STAMP_KEY, 'mainnet', 'BTC', ANCHOR, null)).to.equal(true);
    });
}

function chainCasesAtTheActivation(chain) {
    it('a ' + chain + ' landing after the DOGE landing leaves the DOGE stamp', async function () {
        expect((await agg.receiveValidatedBatch('DOGE', batch(DOGE_CLOCK, 6600000))).accepted).to.equal(true);
        const before = events.length;
        const other = await agg.receiveValidatedBatch(chain, batch(OTHER_CLOCK, 3300000));
        expect(other).to.include({ accepted: true, stored: 0, duplicates: 2 });
        expect([stampOf(FIRST), stampOf(LAST)]).to.deep.equal([DOGE_CLOCK, DOGE_CLOCK]);
        expect(events.slice(before)).to.deep.equal([]);
        const stamps = hub.db.doQuery.getCalls().filter(c => /^UPDATE price_snapshots SET batch_block_time/.test(c.args[0]));
        expect(stamps.map(c => c.args[1][0])).to.not.include(OTHER_CLOCK);
        expect(hub.oraclePublisher.noteBatchLanded.callCount).to.equal(1);
    });

    it('a ' + chain + ' batch alone stores its rounds unlanded, and the DOGE landing stamps them', async function () {
        const other = await agg.receiveValidatedBatch(chain, batch(OTHER_CLOCK, 3300000));
        expect(other).to.include({ accepted: true, stored: 2 });
        expect([stampOf(FIRST), stampOf(LAST)]).to.deep.equal([0, 0]);
        expect(table.get(keyOf(FIRST, 'BTC/USD')).source_chain).to.equal(chain);
        expect(hub.oraclePublisher.noteBatchLanded.called).to.equal(false);
        await agg.receiveValidatedBatch('DOGE', batch(DOGE_CLOCK, 6600000));
        expect([stampOf(FIRST), stampOf(LAST)]).to.deep.equal([DOGE_CLOCK, DOGE_CLOCK]);
        expect(hub.oraclePublisher.noteBatchLanded.calledOnceWith(FIRST, LAST)).to.equal(true);
    });
}

function atTheActivation() {
    beforeEach(function () { setup('mainnet'); armMainnetAt(0); });

    for (const chain of ['LTC', 'BTC']) chainCasesAtTheActivation(chain);

    it('holds the same stamps whichever order the batches are ingested in', async function () {
        const pushes = [['BTC', OTHER_CLOCK - 500, 3300000], ['LTC', OTHER_CLOCK, 2200000], ['DOGE', DOGE_CLOCK, 6600000]];
        const results = [];
        for (const order of [[0, 1, 2], [2, 1, 0], [1, 2, 0]]) {
            setup('mainnet');
            for (const i of order) await agg.receiveValidatedBatch(pushes[i][0], batch(pushes[i][1], pushes[i][2]));
            results.push([stampOf(FIRST), stampOf(LAST)]);
        }
        expect(results).to.deep.equal([[DOGE_CLOCK, DOGE_CLOCK], [DOGE_CLOCK, DOGE_CLOCK], [DOGE_CLOCK, DOGE_CLOCK]]);
    });

    it('a re-landed BTC round keeps the DOGE stamp its row holds', async function () {
        await agg.receiveValidatedBatch('BTC', batch(OTHER_CLOCK, 3300000, { generation: 0 }));
        await agg.receiveValidatedBatch('DOGE', batch(DOGE_CLOCK, 6600000));
        const relanded = await agg.receiveValidatedBatch('BTC', batch(OTHER_CLOCK - 100, 3300001, { generation: 1 }));
        expect(relanded.accepted).to.equal(true);
        expect(table.get(keyOf(FIRST, 'BTC/USD')).push_generation).to.equal(1);
        const upserts = hub.db.doQuery.getCalls().filter(c => /^INSERT INTO price_snapshots/.test(c.args[0].trim())).slice(-2);
        for (const call of upserts) expect(call.args[0]).to.not.include(LANDED_CLOCK_RULE);
        expect([stampOf(FIRST), stampOf(LAST)]).to.deep.equal([DOGE_CLOCK, DOGE_CLOCK]);
    });

    it('a pair an LTC batch fills takes the clock its round holds, in either order', async function () {
        const both = { pairs: ['BTC/USD', 'LTC/USD'] };
        await agg.receiveValidatedBatch('DOGE', batch(DOGE_CLOCK, 6600000));
        expect(await agg.receiveValidatedBatch('LTC', batch(OTHER_CLOCK, 3300000, both))).to.include({ accepted: true, stored: 2 });
        const dogeFirst = allStamps();
        setup('mainnet');
        await agg.receiveValidatedBatch('LTC', batch(OTHER_CLOCK, 3300000, both));
        await agg.receiveValidatedBatch('DOGE', batch(DOGE_CLOCK, 6600000));
        expect(dogeFirst).to.deep.equal(allStamps());
        expect(dogeFirst.map(row => row[2])).to.deep.equal([DOGE_CLOCK, DOGE_CLOCK, DOGE_CLOCK, DOGE_CLOCK]);
    });

    it('judges the signed anchor, not the pushed block index or clock', async function () {
        await agg.receiveValidatedBatch('DOGE', batch(DOGE_CLOCK, 6600000));
        await agg.receiveValidatedBatch('BTC', batch(1, 0));
        expect([stampOf(FIRST), stampOf(LAST)]).to.deep.equal([DOGE_CLOCK, DOGE_CLOCK]);
    });
}

function eitherSideOfAnArmedHeight() {
    beforeEach(function () { setup('mainnet'); armMainnetAt(ANCHOR); });

    it('a batch anchored one below the height keeps the existing landing clock rule on LTC', async function () {
        await agg.receiveValidatedBatch('DOGE', batch(DOGE_CLOCK, 6600000, { anchor: ANCHOR - 1 }));
        await agg.receiveValidatedBatch('LTC', batch(OTHER_CLOCK, 3300000, { anchor: ANCHOR - 1 }));
        expect([stampOf(FIRST), stampOf(LAST)]).to.deep.equal([OTHER_CLOCK, OTHER_CLOCK]);
    });

    it('a batch anchored at the height keeps the DOGE stamp after LTC and BTC landings', async function () {
        await agg.receiveValidatedBatch('DOGE', batch(DOGE_CLOCK, 6600000));
        await agg.receiveValidatedBatch('LTC', batch(OTHER_CLOCK, 3300000));
        await agg.receiveValidatedBatch('BTC', batch(OTHER_CLOCK - 500, 990000));
        expect([stampOf(FIRST), stampOf(LAST)]).to.deep.equal([DOGE_CLOCK, DOGE_CLOCK]);
    });
}

describe('PriceAggregator: landing clock stamp admission', function () {
    beforeEach(function () { sinon.stub(console, 'log'); });
    afterEach(function () { sinon.restore(); });

    describe('below the activation (mainnet as committed)', belowTheActivation);
    describe('the committed row', theCommittedRow);
    describe('at the activation', atTheActivation);
    describe('either side of an armed height', eitherSideOfAnArmedHeight);
});
