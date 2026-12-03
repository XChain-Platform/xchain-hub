'use strict';

// Copyright © 2025-2026 Dankest, LLC
// Based on XChain Platform by Dankest, LLC - https://dankest.llc
//
// SPDX-License-Identifier: AGPL-3.0-or-later

const { expect } = require('chai');
const StateAnchorPublisher = require('../../../../../../src/anchor/publisher');
const ValidatorIdentity = require('../../../../../../src/validators/identity');
const { DB_METHODS } = require('../../../../../helpers/mockHub.js');
const vectors = require('../../../../../fixtures/anchor_archive_vectors.json');

const CHECKPOINT_BLOCK = 70;
const PRICE_BLOCK = 111;
const IDENTITIES = ['11', '22', '33'].map(seed => new ValidatorIdentity(seed.repeat(32)));
const SET = IDENTITIES.map((identity, index) => ({
    pubkey: identity.getPubkeyHex().toLowerCase(), amount: '1', source: 'stake-' + index
}));

function copy(value){
    return JSON.parse(JSON.stringify(value));
}

function buildPub(held){
    held = held || {};
    const pub = new StateAnchorPublisher({
        db: {
            ...DB_METHODS,
            getStateCheckpointByChainAndNetworkAndCheckpointSeq: async () =>
                held.checkpoint ? [held.checkpoint] : [],
            findPriceSnapshotsForRound: async round =>
                (held.prices || []).filter(row => Number(row.round_number) === Number(round))
        },
        network: 'regtest',
        getIdentity: () => IDENTITIES[0],
        getPeerManager: () => ({ broadcast() {} }),
        p2pConfig: {}
    });
    pub.resolveCapabilitySet = async (capability, block) =>
        ((capability === 'oracle_publish' && block === CHECKPOINT_BLOCK) ||
         (capability === 'price' && block === PRICE_BLOCK)) ? SET : [];
    return pub;
}

function signCheckpoint(pub, row){
    const canonical = pub.stateCheckpointCanonical(row);
    row.validator_signatures = JSON.stringify(IDENTITIES.map(identity => ({
        pubkey: identity.getPubkeyHex().toLowerCase(), sig: identity.sign(canonical)
    })));
    return row;
}

function signPrices(pub, rows){
    const canonical = pub.priceSnapshotCanonical(rows);
    const proof = JSON.stringify(IDENTITIES.map(identity => ({
        pubkey: identity.getPubkeyHex().toLowerCase(), sig: identity.sign(canonical)
    })));
    for(const row of rows) row.consensus_proof = proof;
    return rows;
}

function snapshots(){
    return ['oracle_publish', 'price'].flatMap(capability => SET.map(member => ({
        snapshot_block: capability === 'price' ? PRICE_BLOCK : CHECKPOINT_BLOCK,
        capability,
        signing_pubkey: member.pubkey,
        amount: member.amount,
        source: member.source
    })));
}

function archive(extra){
    return Object.assign({
        network: 'regtest', matches: [], calls: [], rewards: [],
        state_checkpoints: [], price_snapshots: [], price_tombstones: [],
        capability_snapshots: snapshots()
    }, extra);
}

function checkpoint(){
    return Object.assign(copy(vectors.C.inputs.checkpoints.find(row => row.snapshot_block === CHECKPOINT_BLOCK)), {
        state_root: 'a'.repeat(64), state_root_version: 1,
        block_merkle_root: 'b'.repeat(64), block_merkle_version: 1
    });
}

function signaturePrices(){
    return copy(vectors.P.inputs.prices.filter(row => row.round_number === 11));
}

describe('archive checkpoint signature set against our held row', () => {
    it('bounds unheld checkpoint signatures before quorum work', async () => {
        const pub = buildPub();
        const row = signCheckpoint(pub, checkpoint());
        const signatures = JSON.parse(row.validator_signatures);
        signatures[0].sig += 'zz';
        row.validator_signatures = JSON.stringify(signatures);
        expect(await pub.verifyArchivedStateCheckpoint(row, { network: 'regtest' })).to.equal(true);

        let resolutions = 0;
        pub.resolveCapabilitySet = async () => { resolutions++; return SET; };
        while (row.validator_signatures.length <= 65535) {
            signatures.push({ pubkey: 'ef'.repeat(32), sig: '00' });
            row.validator_signatures = JSON.stringify(signatures);
        }
        expect(await pub.verifyArchivedStateCheckpoint(row, { network: 'regtest' })).to.equal(false);
        expect(resolutions).to.equal(0);
        for (const bad of ['', '{}', 'null', '[']) {
            row.validator_signatures = bad;
            expect(await pub.verifyArchivedStateCheckpoint(row, { network: 'regtest' })).to.equal(false);
        }
    });

    it('accepts an archived checkpoint equal to our held row', async () => {
        const held = signCheckpoint(buildPub(), checkpoint());
        const pub = buildPub({ checkpoint: copy(held) });
        expect(await pub.verifyArchiveAgainstLocal(archive({
            state_checkpoints: [pub.serializeStateCheckpoint(held)],
            capability_snapshots: snapshots().filter(row => row.capability === 'oracle_publish')
        }), CHECKPOINT_BLOCK, 'regtest')).to.equal(true);
    });

    it('refuses a checkpoint whose signature set differs from our held row, as the anchor body requires', async () => {
        const held = signCheckpoint(buildPub(), checkpoint());
        const pub = buildPub({ checkpoint: copy(held) });
        const archived = pub.serializeStateCheckpoint(held);
        archived.validator_signatures = JSON.stringify(JSON.parse(held.validator_signatures).reverse());
        expect(pub.quorumVerified(pub.stateCheckpointCanonical(archived),
            pub.parseSigs(archived.validator_signatures), SET, false)).to.equal(true);
        expect(await pub.verifyArchiveAgainstLocal(archive({
            state_checkpoints: [archived]
        }), null, 'regtest')).to.equal(false);
    });
});

describe('archive checkpoint and price follower verification', () => {
    it('accepts checkpoint and signature-proofed price quorums', async () => {
        const pub = buildPub();
        const cp = signCheckpoint(pub, checkpoint());
        const prices = signPrices(pub, signaturePrices());
        expect(await pub.verifyArchiveAgainstLocal(archive({
            state_checkpoints: [cp], price_snapshots: prices
        }), null, 'regtest')).to.equal(true);
    });

    it('refuses a forged checkpoint signature', async () => {
        const pub = buildPub();
        const cp = signCheckpoint(pub, checkpoint());
        cp.validator_signatures = JSON.stringify([{
            pubkey: SET[0].pubkey, sig: '00'.repeat(64)
        }]);
        expect(await pub.verifyArchiveAgainstLocal(archive({
            state_checkpoints: [cp]
        }), null, 'regtest')).to.equal(false);
    });

    it('refuses a signature-proofed round with its price group dropped', async () => {
        const pub = buildPub();
        const prices = signPrices(pub, signaturePrices());
        expect(await pub.verifyArchiveAgainstLocal(archive({
            price_snapshots: prices,
            capability_snapshots: snapshots().filter(row => row.capability !== 'price')
        }), null, 'regtest')).to.equal(false);
    });

    it('refuses a batch-proofed row the follower does not hold', async () => {
        const pub = buildPub();
        const batchRow = copy(vectors.P.inputs.prices.find(row => row.round_number === 12));
        expect(await pub.verifyArchiveAgainstLocal(archive({
            price_snapshots: [batchRow]
        }), null, 'regtest')).to.equal(false);
    });

    it('refuses a batch_block_time mismatch against a held price row', async () => {
        const pub = buildPub();
        const local = signaturePrices();
        signPrices(pub, local);
        const archived = copy(local);
        archived[0].batch_block_time = Number(archived[0].batch_block_time) + 1;
        pub.db.findPriceSnapshotsForRound = async () => local;
        expect(await pub.verifyArchiveAgainstLocal(archive({
            price_snapshots: archived
        }), null, 'regtest')).to.equal(false);
    });

});

describe('archive checkpoint and price follower verification', () => {
    it('refuses malformed tombstones before database lookup', async () => {
        const malformed = [
            null, 7, 'BTC/USD', [],
            { round_number: '12', coin_pair: 'BTC/USD' },
            { round_number: 12.5, coin_pair: 'BTC/USD' },
            { round_number: -1, coin_pair: 'BTC/USD' },
            { coin_pair: 'BTC/USD' },
            { round_number: 12, coin_pair: '' },
            { round_number: 12, coin_pair: 7 },
            { round_number: 12, coin_pair: 'BTC/USD', x: 1 },
            { round_number: 12, coin_pair: 'BTC/USD', id: 5 },
            { round_number: 12, coin_pair: 'BTC/USD', validator_signatures: '[]' },
            { coin_pair: 'BTC/USD', round_number: 12 }
        ];
        for(const row of malformed){
            const pub = buildPub();
            let lookups = 0;
            pub.db.findPriceSnapshotsForRound = async () => { lookups++; return []; };
            expect(await pub.verifyArchiveAgainstLocal(archive({ price_tombstones: [row] }), null, 'regtest'))
                .to.equal(false);
            expect(lookups).to.equal(0);
        }
    });

    it('refuses a tombstone over a live local row', async () => {
        const live = copy(vectors.P.inputs.prices.find(row => row.round_number === 12));
        const pub = buildPub({ prices: [live] });
        expect(await pub.verifyArchiveAgainstLocal(archive({
            price_tombstones: [{ round_number: live.round_number, coin_pair: live.coin_pair }]
        }), null, 'regtest')).to.equal(false);

        const unheld = buildPub();
        const prices = signPrices(unheld, signaturePrices());
        const collision = { round_number: prices[0].round_number, coin_pair: prices[0].coin_pair };
        expect(await unheld.verifyArchiveAgainstLocal(archive({
            price_snapshots: prices, price_tombstones: [collision]
        }), null, 'regtest')).to.equal(false);
        expect(await unheld.verifyArchiveAgainstLocal(archive({
            price_snapshots: prices,
            price_tombstones: [{ round_number: prices[0].round_number, coin_pair: 'XCP/USD' }],
            capability_snapshots: snapshots().filter(row => row.capability === 'price')
        }), CHECKPOINT_BLOCK, 'regtest')).to.equal(true);
    });

    it('refuses a tombstone whose pair differs from an archived price row only by case or padding', async () => {
        const unheld = buildPub();
        const prices = signPrices(unheld, signaturePrices());
        const pair = prices[0].coin_pair;
        expect(pair).to.equal(pair.toUpperCase());
        for(const spelling of [pair.toLowerCase(), pair + ' ', pair.toLowerCase() + '  ']){
            expect(await unheld.verifyArchiveAgainstLocal(archive({
                price_snapshots: prices,
                price_tombstones: [{ round_number: prices[0].round_number, coin_pair: spelling }]
            }), null, 'regtest')).to.equal(false);
        }
    });
});
