'use strict';

// Copyright © 2025-2026 Dankest, LLC
// SPDX-License-Identifier: AGPL-3.0-or-later

const sinon = require('sinon');
const { expect } = require('chai');
const { setup, producerRows, walkOf, storedPairs, withId } = require('../helpers/price_round_fixtures.js');
const { HUB_SCHEMA_VERSION } = require('../../../../../src/hub_schema_version.js');

function snapshotPage(rows) {
    return { table: 'price_snapshots', schema_version: HUB_SCHEMA_VERSION, rows };
}

function forgedRounds(env, count) {
    return Array.from({ length: count }, (unused, index) =>
        producerRows(env, 20 + index, index * 2 + 1, { forged: true })).flat();
}

function registerPageProgressTests() {
    it('stores a complete first-page round when the next page fails', async function () {
        const env = setup();
        const first = producerRows(env, 7, 1);
        const fetchPage = sinon.stub();
        fetchPage.onFirstCall().resolves(snapshotPage(first));
        fetchPage.onSecondCall().rejects(new Error('later page failed'));
        const { catchup, logger } = walkOf(env, first, 2, { fetchPage });

        await catchup.run();

        expect(storedPairs(env.db)).to.deep.equal(['7|BTC/USD', '7|LTC/USD']);
        expect(catchup.refusals.size()).to.equal(0);
        expect(logger.warn.calledWithMatch('later page failed')).to.equal(true);
    });

    it('keeps the walk group buffer within its budget plus one row', async function () {
        const env = setup();
        const rows = Array.from({ length: 8 }, (unused, index) =>
            producerRows(env, 30 + index, index * 2 + 1)).flat();
        const largestRow = Math.max(...rows.map(row => Buffer.byteLength(JSON.stringify(row))));
        const budget = largestRow * 2;
        const { catchup } = walkOf(env, rows, 2, { maxBufferedBytesPerWalk: budget });
        const seen = [];
        const processBatch = catchup.processBatch.bind(catchup);
        sinon.stub(catchup, 'processBatch').callsFake(async (walk, page) => {
            await processBatch(walk, page);
            seen.push(walk.roundGroupBytes || 0);
        });

        await catchup.run();

        expect(catchup.maxBufferedBytesPerWalk).to.equal(budget);
        expect(seen.some(value => value > 0)).to.equal(true);
        expect(Math.max(...seen)).to.be.at.most(budget + largestRow);
        expect(storedPairs(env.db)).to.have.length(16);
    });
}

function registerSplitRoundTests() {
    it('joins a round whose rows straddle an early buffer flush', async function () {
        const env = setup();
        const [targetBtc, targetLtc] = producerRows(env, 7, 1);
        const middle = producerRows(env, 8, 2);
        const rows = [withId(targetBtc, 1), ...middle, withId(targetLtc, 4)];
        const budget = Buffer.byteLength(JSON.stringify(rows[0])) + 1;
        const { catchup } = walkOf(env, rows, 2, { maxBufferedBytesPerWalk: budget });
        const processBatch = catchup.processBatch.bind(catchup);
        let sawPooledFragment = false;
        sinon.stub(catchup, 'processBatch').callsFake(async (walk, page) => {
            await processBatch(walk, page);
            sawPooledFragment = sawPooledFragment || Boolean(walk.pool && walk.pool.size > 0);
        });

        await catchup.run();

        expect(sawPooledFragment).to.equal(true);
        expect(storedPairs(env.db)).to.include.members(['7|BTC/USD', '7|LTC/USD']);
        expect(catchup.refusals.size()).to.equal(0);
    });

    it('preserves an earlier split-retry reservation when a walk aborts', async function () {
        const env = setup();
        const fragment = [producerRows(env, 7, 1)[0]];
        const fetchPage = sinon.stub();
        fetchPage.onFirstCall().resolves(snapshotPage(fragment));
        fetchPage.onSecondCall().rejects(new Error('later page failed'));
        const { catchup } = walkOf(env, fragment, 1, { fetchPage });
        const reservation = new Set(['existing-reservation']);
        catchup.splitRetryRounds = new Map([['price_snapshots', reservation]]);
        catchup.splitRetryHolds = new Map([['price_snapshots', 2]]);

        await catchup.run();

        expect(catchup.splitRetryRounds.get('price_snapshots')).to.equal(reservation);
        expect(catchup.splitRetryHolds.get('price_snapshots')).to.equal(2);
    });
}

function registerRefusalVisibilityTest() {
    it('leaves the new refusal reason visible after remembered producer rounds', async function () {
        const env = setup();
        const rows = forgedRounds(env, 11);
        const { catchup, logger } = walkOf(env, rows, 1000);
        await catchup.run();
        expect(catchup.refusals.size()).to.equal(11);
        rows.push(...producerRows(env, 31, 23, { forged: true }));
        logger.warn.resetHistory();

        await catchup.run();

        const lines = logger.warn.getCalls().map(call => String(call.args[0]));
        expect(lines.some(line => line.includes('refused on an earlier walk'))).to.equal(false);
        expect(lines.some(line => line.includes('row 23') && line.includes('insufficient quorum'))).to.equal(true);
        expect(lines.some(line => line.includes('(22 already known)'))).to.equal(true);
    });
}

describe('price catch-up producer walk progress', function () {
    afterEach(function () { sinon.restore(); });
    registerPageProgressTests();
    registerSplitRoundTests();
    registerRefusalVisibilityTest();
});
