'use strict';

// Copyright © 2025-2026 Dankest, LLC
// SPDX-License-Identifier: AGPL-3.0-or-later

const crypto = require('crypto');
const sinon = require('sinon');
const { expect } = require('chai');
const PriceAggregator = require('../../../../../src/oracle/price_aggregator.js');
const { verifyPriceSnapshot, verifyOraclePrice } =
    require('../../../../../src/oracle/price_aggregator/catchup_verifiers.js');
const { sameValue, groupAgrees } = require('../../../../../src/peers/hub_db/price_round_groups.js');
const { createMockHub } = require('../../../../helpers/mockHub.js');

function validator() {
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
    return {
        pubkey: publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('hex'),
        sign: payload => crypto.sign(null, Buffer.from(payload), privateKey).toString('hex')
    };
}

function signedRoundSetup() {
    const validators = [validator(), validator(), validator(), validator()];
    const hub = createMockHub();
    const aggregator = new PriceAggregator(hub);
    hub.priceAggregator = aggregator;
    hub.capabilitySnapshot = {
        getSnapshot: sinon.stub().resolves({
            count: validators.length,
            validators: validators.map(item => ({ pubkey: item.pubkey, amount: '1' }))
        })
    };
    const data = {
        round: 7, timestamp: 1700000000, btc_block_height: 799000, block_index: 800000,
        action_index: 42, push_generation: 3, pairs: [{ pair: 'BTC/USD', price: '50000' }]
    };
    const payload = aggregator.buildPriceV0Payload(data.round, data.timestamp, data.pairs, data.btc_block_height, null);
    data.sigs = validators.slice(0, 3).map(item => ({ pubkey: item.pubkey, sig: item.sign(payload) }))
        .sort((a, b) => (a.pubkey < b.pubkey ? -1 : 1));
    const row = {
        id: 11, round_number: 7, coin_pair: 'BTC/USD', price: '50000', reference_block: 800000,
        reference_chain: 'BTC', block_timestamp: 1700000000, validator_count: 3, consensus_round: 1,
        consensus_proof: JSON.stringify(data.sigs), status: 'finalized', source_chain: 'BTC',
        source_action_index: 42, push_generation: 3, batch_block_time: 0,
        admit_block_btc: null, admit_block_ltc: null, admit_block_doge: null
    };
    return { hub, data, row };
}

function oracleRow() {
    return {
        id: 21, source_address: 'oracle-address', source_chain: 'BTC', coin: 'BTC', tick: 'TOKEN',
        fiat: 'USD', value: '1.25', fee: '0.01', memo: null, block_time: 1700000000,
        effective_at: 1700086400, action_index: 42, push_generation: 3, admit_block: null
    };
}

afterEach(function () { sinon.restore(); });

describe('price catch-up scalar fields', function () {
    it('refuses an array-wrapped signed field on a pushed price round row', async function () {
        const { row } = signedRoundSetup();
        const context = { peer: 'ws://peer' };
        expect(await verifyPriceSnapshot(row, context)).to.deep.equal({ ok: false,
            reason: 'pushed or batch price round is not mirrored by catch-up', notMirrored: true });
        const accepted = {};
        for (const field of ['round_number', 'coin_pair', 'price', 'reference_block',
            'block_timestamp', 'source_action_index']) {
            const wrapped = Object.assign({}, row, { [field]: [row[field]] });
            expect(String(wrapped[field]), field).to.equal(String(row[field]));
            accepted[field] = (await verifyPriceSnapshot(wrapped, context)).ok;
        }
        expect(accepted).to.deep.equal({ round_number: false, coin_pair: false, price: false,
            reference_block: false, block_timestamp: false, source_action_index: false });
    });

    it('refuses an array-wrapped field on a producer round row before the proof check', async function () {
        const { hub, data, row } = signedRoundSetup();
        const producer = Object.assign({}, row, { source_chain: 'DOGE', source_action_index: null,
            push_generation: 0, reference_block: data.btc_block_height });
        expect(await verifyPriceSnapshot(producer, { hub, priceRoundRows: [producer] }))
            .to.deep.equal({ ok: true });
        const verdicts = {};
        for (const field of ['round_number', 'validator_count', 'price']) {
            const wrapped = Object.assign({}, producer, { [field]: [producer[field]] });
            verdicts[field] = await verifyPriceSnapshot(wrapped, { hub, priceRoundRows: [wrapped] });
        }
        expect(verdicts).to.deep.equal({
            round_number: { ok: false, reason: 'price snapshot round_number is not a scalar' },
            validator_count: { ok: false, reason: 'price snapshot validator_count is not a scalar' },
            price: { ok: false, reason: 'price snapshot price is not a scalar' }
        });
    });
});

describe('price catch-up scalar comparison and oracle rows', function () {
    it('never treats an object as equal to the scalar it stringifies to', function () {
        expect(sameValue(['0.0001234'], '0.0001234')).to.equal(false);
        expect(sameValue('BTC/USD', ['BTC/USD'])).to.equal(false);
        expect(sameValue('7', 7)).to.equal(true);
        expect(sameValue(null, undefined)).to.equal(true);
        const base = { round_number: 7, coin_pair: 'BTC/USD', price: '1', reference_block: 800000,
            reference_chain: 'BTC', source_chain: 'DOGE', source_action_index: null, push_generation: 0,
            block_timestamp: 1700000000, validator_count: 3, consensus_proof: '[]', status: 'finalized',
            admit_block_btc: null, admit_block_ltc: null, admit_block_doge: null };
        const other = Object.assign({}, base, { coin_pair: 'LTC/USD' });
        expect(groupAgrees(base, [base, other])).to.equal(true);
        const wrapped = Object.assign({}, other, { block_timestamp: [1700000000] });
        expect(groupAgrees(base, [base, wrapped])).to.equal(false);
    });

    it('refuses an array-wrapped column on a mirrored oracle price row', async function () {
        const db = { getPriceIngestWatermark: sinon.stub().resolves(null) };
        const context = { peer: 'ws://peer', authenticated: true, signerSetPeer: true, db, network: 'testnet' };
        const scalar = Object.assign(oracleRow(), { admit_block: 800000 });
        expect(await verifyOraclePrice(scalar, context)).to.deep.equal({ ok: true });
        const verdicts = {};
        const expected = {};
        for (const field of ['value', 'fee', 'block_time', 'effective_at', 'action_index', 'admit_block']) {
            const row = Object.assign({}, scalar, { [field]: [scalar[field]] });
            verdicts[field] = await verifyOraclePrice(row, context);
            expected[field] = { ok: false, reason: 'oracle price ' + field + ' is not a scalar' };
        }
        expect(verdicts).to.deep.equal(expected);
    });
});
