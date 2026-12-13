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
// The orphaned-landing reset a PRICE retraction runs reads the clock each retracted batch
// row holds and clears self-finalized rows of its window that hold the same clock. Where a
// batch can stamp no landing clock (price_batch_stamp_admission.js), a retracted row is
// judged on its own signed batch anchor: at or above the activation a row outside the set
// holds a clock an admitted batch stamped, and that clock is not cleared.

const sinon        = require('sinon');
const { expect }   = require('chai');
const prices       = require('../../../../src/db/prices/index.js');
const gateRegistry = require('../../../../src/consensus/gate_registry');
const { retractFromActionIndex } = require('../../../../src/oracle/price_aggregator/retract.js');

const STAMP_KEY = 'oracle/price_batch_stamp_admission.PRICE_BATCH_STAMP_ADMISSION_ACTIVATION';
const HEIGHT = 799101;

// Two retracted windows: one anchored below HEIGHT, one at it.
function windowRows() {
    return [
        { batch_block_time: 5000, first_round: 100, last_round: 105, btc_block_height: HEIGHT - 1 },
        { batch_block_time: 6000, first_round: 200, last_round: 205, btc_block_height: HEIGHT },
    ];
}

function armMainnetAt(height) {
    const real = gateRegistry.activeAt;
    sinon.stub(gateRegistry, 'activeAt').callsFake((key, network, coin, h, time) =>
        key === STAMP_KEY && network === 'mainnet' ? h >= height : real(key, network, coin, h, time));
}

async function readsAnchorsOnlyWhenJudged() {
    const doQuery = sinon.stub();
    doQuery.onCall(0).resolves(windowRows());
    doQuery.onCall(1).resolves([]);
    doQuery.onCall(2).resolves(windowRows());
    doQuery.onCall(3).resolves([]);
    await prices.findSelfFinalizedRoundsForBatchRetraction.call({ doQuery }, 'BTC', 40, 50, 7, true, true);
    await prices.findSelfFinalizedRoundsForBatchRetraction.call({ doQuery }, 'BTC', 40, 50, 7, true, true,
        anchor => anchor < HEIGHT);
    expect(doQuery.getCall(0).args[0]).to.not.include('btc_block_height');
    expect(doQuery.getCall(1).args[1]).to.deep.equal([100, 105, 5000, 200, 205, 6000]);
    expect(doQuery.getCall(2).args[0]).to.include("'$.batch.btc_block_height')) AS UNSIGNED) AS btc_block_height FROM");
    expect(doQuery.getCall(3).args[1]).to.deep.equal([100, 105, 5000]);
}

function retractionSelf(network, calls) {
    return {
        hub: { network },
        fenceNetwork: () => network,
        waitForCoveredPriceWrites: async () => {},
        emit: () => {},
        db: {
            bumpPriceIngestWatermark: async () => {},
            findSelfFinalizedRoundsForBatchRetraction: async (...args) => { calls.push(args); return []; },
            resetSelfFinalizedBatchBlockTimeForRetraction: async () => ({ affectedRows: 0 }),
            insertPriceTombstonesForRetraction: async () => ({ affectedRows: 0 }),
            deletePriceSnapshotsForRetraction: async () => ({ affectedRows: 0 }),
            deleteOraclePricesForRetraction: async () => ({ affectedRows: 0 }),
        },
    };
}

async function judgesOnlyOutsideTheSetOnAnArmedNetwork() {
    const calls = [];
    await retractFromActionIndex.call(retractionSelf('mainnet', calls), 'BTC', 40, 50, 7);
    expect(calls[0]).to.have.length(6);
    armMainnetAt(HEIGHT);
    await retractFromActionIndex.call(retractionSelf('mainnet', calls), 'DOGE', 40, 50, 7);
    expect(calls[1]).to.have.length(6);
    await retractFromActionIndex.call(retractionSelf('mainnet', calls), 'LTC', 40, 50, 7);
    expect(calls[2]).to.have.length(7);
    expect([HEIGHT - 1, HEIGHT].map(calls[2][6])).to.deep.equal([true, false]);
}

describe('PRICE retraction: orphaned-landing reset on the signed batch anchor', function () {
    beforeEach(function () { sinon.stub(console, 'log'); });
    afterEach(function () { sinon.restore(); });

    it('reads anchors only when judged, and drops a window that stamped no clock',
        readsAnchorsOnlyWhenJudged);
    it('judges only a coin outside the set, and only once the row is armed on the network',
        judgesOnlyOutsideTheSetOnAnArmedNetwork);
});
