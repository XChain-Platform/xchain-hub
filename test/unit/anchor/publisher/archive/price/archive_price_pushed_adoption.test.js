'use strict';

// Copyright © 2025-2026 Dankest, LLC
// Based on XChain Platform by Dankest, LLC - https://dankest.llc
//
// SPDX-License-Identifier: AGPL-3.0-or-later

const sinon = require('sinon');
const { expect } = require('chai');
const StateAnchorPublisher = require('../../../../../../src/anchor/publisher');
const ValidatorIdentity = require('../../../../../../src/validators/identity');
const { DB_METHODS } = require('../../../../../helpers/mockHub.js');

const IDENTITIES = ['11', '22', '33'].map(seed => new ValidatorIdentity(seed.repeat(32)));
const SET = IDENTITIES.map((identity, index) => ({
    pubkey: identity.getPubkeyHex().toLowerCase(), amount: '1', source: 'stake-' + index
}));
const CASES = [
    { round: 28215, btc: 981108, doge: 6508375, action: 53327, generation: 4 },
    { round: 28493, btc: 981351, doge: 6510995, action: 53460, generation: 6 }
];

function producerRows(testCase){
    return ['BTC/AUD', 'DOGE/AUD'].map((coinPair, index) => ({
        id: index + 1,
        round_number: testCase.round,
        coin_pair: coinPair,
        price: index === 0 ? '72048.70000000' : '0.07500000',
        reference_block: testCase.btc,
        reference_chain: 'BTC',
        block_timestamp: 1798062600,
        validator_count: 3,
        consensus_round: 1,
        consensus_proof: '[]',
        status: 'finalized',
        source_chain: 'DOGE',
        source_action_index: null,
        batch_block_time: 1798063904,
        admit_block_btc: testCase.btc + 4,
        admit_block_ltc: 3235205,
        admit_block_doge: testCase.doge - 6
    }));
}

function signRows(pub, rows, forged){
    const canonical = pub.priceSnapshotCanonical(rows, 'regtest');
    const proof = JSON.stringify(IDENTITIES.map(identity => ({
        pubkey: identity.getPubkeyHex().toLowerCase(),
        sig: forged ? 'ab'.repeat(64) : identity.sign(canonical)
    })));
    for(const row of rows) row.consensus_proof = proof;
    return rows;
}

function pushedRows(rows, testCase){
    return rows.map(row => Object.assign({}, row, {
        reference_block: testCase.doge,
        reference_chain: 'DOGE',
        consensus_proof: '[]',
        source_chain: 'DOGE',
        source_action_index: testCase.action,
        push_generation: testCase.generation
    }));
}

function persistentDb(initial){
    const stored = initial.map(row => Object.assign({}, row));
    const db = {
        ...DB_METHODS,
        findPriceSnapshotsForRound: async round =>
            stored.filter(row => Number(row.round_number) === Number(round)),
        setFinalizedPriceSnapshotRound: sinon.stub().callsFake(async (
            round, prices, referenceBlock, blockTimestamp, validatorCount, proof, admit
        ) => {
            for(const price of prices){
                const held = stored.find(row => Number(row.round_number) === Number(round) &&
                    row.coin_pair === price.coinPair);
                Object.assign(held, {
                    price: price.price, reference_block: referenceBlock, reference_chain: 'BTC',
                    block_timestamp: blockTimestamp, validator_count: validatorCount,
                    consensus_proof: proof, source_chain: 'DOGE', source_action_index: null,
                    push_generation: 0, admit_block_btc: admit.admit_block_btc,
                    admit_block_ltc: admit.admit_block_ltc, admit_block_doge: admit.admit_block_doge
                });
            }
        })
    };
    return { db, stored };
}

function publisher(db){
    const pub = new StateAnchorPublisher({
        db, network: 'regtest', p2pConfig: {}, getIdentity: () => IDENTITIES[0],
        getPeerManager: () => ({ broadcast() {} })
    });
    pub.resolveCapabilitySet = async capability => capability === 'price' ? SET : [];
    return pub;
}

describe('archive adoption of quorum-signed price rows over pushed rows', function () {
    afterEach(function () { sinon.restore(); });

    for(const testCase of CASES){
        it('adopts the round ' + testCase.round + ' BTC row and keeps it across restart', async function () {
            const seed = producerRows(testCase);
            const state = persistentDb(pushedRows(seed, testCase));
            const first = publisher(state.db);
            const archived = signRows(first, producerRows(testCase));

            expect(await first.verifyArchivedPriceGroup(archived, { network: 'regtest' })).to.equal(true);
            expect(state.db.setFinalizedPriceSnapshotRound.calledOnce).to.equal(true);
            expect(state.stored.map(row => Number(row.reference_block)))
                .to.deep.equal([testCase.btc, testCase.btc]);
            expect(state.stored.every(row => row.source_action_index === null &&
                Number(row.push_generation) === 0)).to.equal(true);

            const restarted = publisher(state.db);
            expect(await restarted.verifyArchivedPriceGroup(archived, { network: 'regtest' })).to.equal(true);
            expect(state.db.setFinalizedPriceSnapshotRound.calledOnce).to.equal(true);
        });
    }

    it('does not adopt a producer row whose signatures are forged', async function () {
        const testCase = CASES[0];
        const state = persistentDb(pushedRows(producerRows(testCase), testCase));
        const pub = publisher(state.db);
        const archived = signRows(pub, producerRows(testCase), true);

        expect(await pub.verifyArchivedPriceGroup(archived, { network: 'regtest' })).to.equal(false);
        expect(state.db.setFinalizedPriceSnapshotRound.called).to.equal(false);
        expect(state.stored.every(row => Number(row.reference_block) === testCase.doge)).to.equal(true);
    });

    it('does not replace a signed producer row with an unsigned pushed row', async function () {
        const testCase = CASES[0];
        const state = persistentDb(producerRows(testCase));
        const pub = publisher(state.db);
        const pushed = pushedRows(producerRows(testCase), testCase);

        expect(await pub.verifyArchivedPriceGroup(pushed, { network: 'regtest' })).to.equal(false);
        expect(state.db.setFinalizedPriceSnapshotRound.called).to.equal(false);
        expect(state.stored.every(row => Number(row.reference_block) === testCase.btc)).to.equal(true);
    });
});
