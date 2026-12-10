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

const { expect } = require('chai');
const sinon = require('sinon');
const { HUB_SCHEMA_VERSION } = require('../../../../src/hub_schema_version.js');
const { MIRRORED_TABLES } = require('../../../../src/peers/hub_db/catchup_verifiers.js');
const { makeCatchup } = require('./helpers/peer_catchup_harness.js');

const page = (table, rows, schemaVersion = HUB_SCHEMA_VERSION) => ({
    table, schema_version: schemaVersion, rows
});
const ids = (first, second) => [{ id: first }, { id: second }];

function producerRow(id, coinPair) {
    return {
        id, round_number: 7, coin_pair: coinPair, price: '10', status: 'finalized',
        reference_chain: 'BTC', source_chain: 'DOGE', source_action_index: null, push_generation: 0,
        reference_block: 100, block_timestamp: 200, validator_count: 1,
        consensus_proof: '[{"sig":"round-7"}]'
    };
}

function keepPeerAvailable(catchup) {
    catchup.feedBackoff.isBackedOff = () => false;
    return catchup;
}

afterEach(function () { sinon.restore(); });

describe('hub DB peer catch-up walk order', function () {
    it('walks the default mirrored tables with price snapshots last', async function () {
        const fetchPage = sinon.stub().callsFake(async (peer, table) => page(table, []));
        const catchup = makeCatchup({ tables: undefined, fetchPage });
        await catchup.run();
        const expected = MIRRORED_TABLES.filter(table => table !== 'price_snapshots').concat('price_snapshots');
        expect(fetchPage.getCalls().map(call => call.args[1])).to.deep.equal(expected);
        expect(MIRRORED_TABLES[0]).to.equal('price_snapshots');
    });

    it('leaves a custom order without price snapshots untouched', async function () {
        const tables = ['list_snapshots', 'oracle_prices', 'bridge_transfers'];
        const fetchPage = sinon.stub().callsFake(async (peer, table) => page(table, []));
        const catchup = makeCatchup({ tables, fetchPage });
        await catchup.run();
        expect(fetchPage.getCalls().map(call => call.args[1])).to.deep.equal(tables);
    });

    it('catches up later registry tables before price snapshots begins paging', async function () {
        let oracleCaughtWhenPriceFetchStarted;
        const fetchPage = sinon.stub().callsFake(async (peer, table) => {
            if (table === 'price_snapshots') {
                oracleCaughtWhenPriceFetchStarted = catchup.tableCaughtUp('oracle_prices');
            }
            return page(table, []);
        });
        const catchup = makeCatchup({ tables: undefined, fetchPage });
        await catchup.run();
        expect(oracleCaughtWhenPriceFetchStarted).to.equal(true);
        expect(fetchPage.lastCall.args[1]).to.equal('price_snapshots');
    });
});

describe('hub DB peer catch-up resume cursors', function () {
    it('resumes after the last of two fully stored pages', async function () {
        const storeRow = sinon.stub().resolves();
        const fetchPage = sinon.stub().callsFake(async (peer, table) => {
            if (fetchPage.callCount === 1) return page(table, ids(1, 2));
            if (fetchPage.callCount === 2) return page(table, ids(3, 4));
            if (fetchPage.callCount === 3) throw new Error('peer dropped');
            return page(table, []);
        });
        const catchup = keepPeerAvailable(makeCatchup({ fetchPage,
            hasRow: sinon.stub().resolves(false), storeRow }));
        await catchup.run();
        expect(storeRow.callCount).to.equal(4);
        await catchup.run();
        expect(fetchPage.getCalls().map(call => call.args[2])).to.deep.equal([0, 2, 4, 4]);
    });

    it('clears a saved cursor after a walk ends normally', async function () {
        const fetchPage = sinon.stub().callsFake(async (peer, table) => {
            if (fetchPage.callCount === 1) return page(table, ids(1, 2));
            if (fetchPage.callCount === 2) throw new Error('peer dropped');
            return page(table, []);
        });
        const catchup = keepPeerAvailable(makeCatchup({ fetchPage,
            hasRow: sinon.stub().resolves(false), storeRow: sinon.stub().resolves() }));
        await catchup.run();
        await catchup.run();
        await catchup.run();
        expect(fetchPage.getCalls().map(call => call.args[2])).to.deep.equal([0, 2, 2, 0]);
    });
});

describe('hub DB peer catch-up resume cursor safety', function () {
    it('replays buffered producer rows when their round straddles an aborted walk', async function () {
        const verifier = sinon.stub().callsFake(async (row, context) => ({
            ok: context.priceRoundRows.length === 2, reason: 'incomplete round'
        }));
        const storeRound = sinon.stub().resolves();
        const first = producerRow(1, 'BTC/USD');
        const second = producerRow(3, 'LTC/USD');
        const fetchPage = sinon.stub().callsFake(async (peer, table, cursor) => {
            if (fetchPage.callCount === 2) throw new Error('peer dropped');
            if (cursor === 0) return page(table, [first, { id: 2 }]);
            if (cursor === 2) return page(table, [second, { id: 4 }]);
            return page(table, []);
        });
        const catchup = keepPeerAvailable(makeCatchup({ fetchPage, getVerifier: () => verifier,
            hasRow: async (table, row) => !row.status,
            localRoundRows: sinon.stub().resolves([]), storeRound }));
        await catchup.run();
        await catchup.run();
        expect(fetchPage.getCalls().map(call => call.args[2])).to.deep.equal([0, 2, 0, 2, 4]);
        expect(storeRound.calledOnce).to.equal(true);
        expect(storeRound.firstCall.args[1].map(row => row.coin_pair))
            .to.deep.equal(['BTC/USD', 'LTC/USD']);
    });

    it('keeps the cursor at the last full page when processing throws mid-page', async function () {
        const storeRow = sinon.stub().resolves();
        storeRow.onCall(3).rejects(new Error('storage failed'));
        const fetchPage = sinon.stub().callsFake(async (peer, table) => {
            if (fetchPage.callCount === 1) return page(table, ids(1, 2));
            if (fetchPage.callCount === 2) return page(table, ids(3, 4));
            return page(table, []);
        });
        const catchup = keepPeerAvailable(makeCatchup({ fetchPage,
            hasRow: sinon.stub().resolves(false), storeRow }));
        await catchup.run();
        await catchup.run();
        expect(fetchPage.getCalls().map(call => call.args[2])).to.deep.equal([0, 2, 2]);
    });

    for (const [name, invalidPage] of [
        ['an invalid page', { table: 'price_snapshots', schema_version: HUB_SCHEMA_VERSION, rows: null }],
        ['a schema mismatch', page('price_snapshots', [], HUB_SCHEMA_VERSION + 1)]
    ]) {
        it('clears a saved cursor after a peer returns ' + name, async function () {
            const fetchPage = sinon.stub().callsFake(async (peer, table) => {
                if (fetchPage.callCount === 1) return page(table, ids(1, 2));
                if (fetchPage.callCount === 2) throw new Error('peer dropped');
                if (fetchPage.callCount === 3) return invalidPage;
                return page(table, []);
            });
            const catchup = keepPeerAvailable(makeCatchup({ fetchPage,
                hasRow: sinon.stub().resolves(false), storeRow: sinon.stub().resolves() }));
            await catchup.run();
            await catchup.run();
            await catchup.run();
            expect(fetchPage.getCalls().map(call => call.args[2])).to.deep.equal([0, 2, 2, 0]);
        });
    }
});
