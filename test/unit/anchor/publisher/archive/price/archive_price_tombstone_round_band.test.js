'use strict';

// Copyright © 2025-2026 Dankest, LLC
// Based on XChain Platform by Dankest, LLC - https://dankest.llc
//
// SPDX-License-Identifier: AGPL-3.0-or-later

const { expect } = require('chai');
const StateAnchorPublisher = require('../../../../../../src/anchor/publisher');
const ValidatorIdentity = require('../../../../../../src/validators/identity');
const { DB_METHODS } = require('../../../../../helpers/mockHub.js');

const ROUND_INTERVAL_MS = 600000;
const CURRENT_ROUND = 5000;
const IDENTITY = new ValidatorIdentity('11'.repeat(32));

// A schedule whose clock round is CURRENT_ROUND for the whole test run.
function schedule(){
    return {
        epochStart: Date.now() - CURRENT_ROUND * ROUND_INTERVAL_MS - ROUND_INTERVAL_MS / 2,
        roundInterval: String(ROUND_INTERVAL_MS)
    };
}

function buildPub(opts){
    opts = opts || {};
    const pub = new StateAnchorPublisher({
        db: {
            ...DB_METHODS,
            findPriceSnapshotsForRound: async round => {
                pub.lookups.push(Number(round));
                return (opts.held || []).filter(row => Number(row.round_number) === Number(round));
            },
            getPriceTombstoneByRoundAndPair: async (round, pair) =>
                (opts.tombstones || []).filter(row =>
                    Number(row.round_number) === Number(round) && row.coin_pair === pair)
        },
        network: 'regtest',
        oracle: opts.oracle === undefined ? schedule() : opts.oracle,
        getIdentity: () => IDENTITY,
        getPeerManager: () => ({ broadcast() {} }),
        p2pConfig: {}
    });
    pub.lookups = [];
    pub.resolveCapabilitySet = async () => [];
    return pub;
}

function archive(tombstones){
    return {
        network: 'regtest', matches: [], calls: [], rewards: [],
        state_checkpoints: [], price_snapshots: [], price_tombstones: tombstones,
        capability_snapshots: []
    };
}

describe('archive price tombstone round against this hub\'s own oracle schedule', () => {
    it('refuses an unheld tombstone for a round past the schedule, before any lookup', async () => {
        for(const round of [CURRENT_ROUND + 3, CURRENT_ROUND + 1000, 888100012, Number.MAX_SAFE_INTEGER]){
            const pub = buildPub();
            const row = { round_number: round, coin_pair: 'BTC/USD' };
            expect(await pub.verifyArchivedPriceTombstone(row, archive([row])), 'round ' + round)
                .to.equal(false);
            expect(await pub.verifyArchiveAgainstLocal(archive([row]), null, 'regtest'), 'round ' + round)
                .to.equal(false);
            expect(pub.lookups, 'round ' + round).to.deep.equal([]);
        }
    });

    it('refuses a future tombstone even when an honest past tombstone rides beside it', async () => {
        const pub = buildPub();
        const rows = [
            { round_number: CURRENT_ROUND - 10, coin_pair: 'BTC/USD' },
            { round_number: CURRENT_ROUND + 500, coin_pair: 'BTC/USD' }
        ];
        expect(await pub.verifyArchiveAgainstLocal(archive(rows), null, 'regtest')).to.equal(false);
    });
});

describe('archive price tombstone honest path', () => {
    it('accepts an unheld tombstone for a past or current round, as a late joiner must', async () => {
        for(const round of [0, 1, CURRENT_ROUND - 4000, CURRENT_ROUND - 1, CURRENT_ROUND]){
            const pub = buildPub();
            const row = { round_number: round, coin_pair: 'BTC/USD' };
            expect(await pub.verifyArchivedPriceTombstone(row, archive([row])), 'round ' + round)
                .to.equal(true);
            expect(await pub.verifyArchiveAgainstLocal(archive([row]), null, 'regtest'), 'round ' + round)
                .to.equal(true);
            expect(pub.lookups, 'round ' + round).to.include(round);
        }
    });

    it('accepts a round inside the clock-skew tolerance ahead of this hub', async () => {
        for(const round of [CURRENT_ROUND + 1, CURRENT_ROUND + 2]){
            const pub = buildPub();
            const row = { round_number: round, coin_pair: 'BTC/USD' };
            expect(await pub.verifyArchiveAgainstLocal(archive([row]), null, 'regtest'), 'round ' + round)
                .to.equal(true);
        }
    });

    it('accepts a tombstone over a held skipped marker and refuses one over a live row', async () => {
        const round = CURRENT_ROUND - 3;
        const skipped = buildPub({ held: [{ round_number: round, coin_pair: 'BTC/USD', status: 'skipped' }] });
        const row = { round_number: round, coin_pair: 'BTC/USD' };
        expect(await skipped.verifyArchiveAgainstLocal(archive([row]), null, 'regtest')).to.equal(true);
        const live = buildPub({ held: [{ round_number: round, coin_pair: 'BTC/USD', status: 'finalized' }] });
        expect(await live.verifyArchiveAgainstLocal(archive([row]), null, 'regtest')).to.equal(false);
    });

    it('re-verifies the leader\'s own recorded tombstone out of quarantine', async () => {
        const own = { round_number: CURRENT_ROUND - 2, coin_pair: 'BTC/USD' };
        const pub = buildPub({ tombstones: [own] });
        expect(await pub.reverifyQuarantinedArchiveRow({
            kind: 'price_tombstones', row_key: own.round_number + ':' + own.coin_pair, network: 'regtest'
        })).to.equal(true);
    });

    it('keeps the no-schedule answer of a hub without an oracle round', async () => {
        const pub = buildPub({ oracle: null });
        const row = { round_number: CURRENT_ROUND + 1000, coin_pair: 'BTC/USD' };
        expect(await pub.verifyArchivedPriceTombstone(row, archive([row]))).to.equal(true);
    });
});
