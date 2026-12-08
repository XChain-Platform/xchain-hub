/*********************************************************************
 *
 * Copyright © 2025-2026 Dankest, LLC
 * Based on XChain Platform by Dankest, LLC - https://dankest.llc
 *
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * This file is part of XChain Platform. Licensed under the GNU Affero
 * General Public License v3.0 or later; see LICENSE.md. A commercial
 * license (without AGPL source-disclosure terms) is available -
 * contact legal@dankest.llc.
 *
 ********************************************************************/

'use strict';

const sinon = require('sinon');
const { expect } = require('chai');
const { createMissLog } = require('../../../../src/api/rest/capability_snapshot_proof/miss_log.js');

let clock;
afterEach(function () {
    if (clock) clock.restore();
    clock = null;
});

describe('capability snapshot proof not-checkpointed diagnostic', function () {
    it('names the block and exponentially backs off repeated misses per block', async function () {
        clock = sinon.useFakeTimers({ now: 0, toFake: ['Date'] });
        const logger = { warn: sinon.spy() };
        const db = { countCapabilitySnapshotChainIdStamps: sinon.stub().resolves([{ rows_total: 3, rows_null: '1' }]) };
        const log = createMissLog({ logger });

        expect(await log.report(db, 34, 28)).to.equal(true);
        expect(logger.warn.firstCall.args[0]).to.equal('CapabilitySnapshotProof: no snapshot_checkpoints row at ' +
            'BTC block 28 for snapshot_block 34 (answering SNAPSHOT_NOT_YET_CHECKPOINTED); capability_snapshots ' +
            'at that block: 1 of 3 row(s) with NULL btc_chain_id');
        await clock.tickAsync(59999);
        expect(await log.report(db, 34, 28)).to.equal(false);
        expect(await log.report(db, 40, 34)).to.equal(true);
        await clock.tickAsync(1);
        expect(await log.report(db, 34, 28)).to.equal(true);
        await clock.tickAsync(119999);
        expect(await log.report(db, 34, 28)).to.equal(false);
        await clock.tickAsync(1);
        expect(await log.report(db, 34, 28)).to.equal(true);
        expect(logger.warn.callCount).to.equal(4);
    });
});

describe('capability snapshot proof warning backoff', function () {
    it('caps the repeated-miss backoff at one hour', async function () {
        clock = sinon.useFakeTimers({ now: 0, toFake: ['Date'] });
        const logger = { warn: sinon.spy() };
        const db = { countCapabilitySnapshotChainIdStamps: sinon.stub().resolves([{ rows_total: 2, rows_null: 1 }]) };
        const log = createMissLog({ logger });

        expect(await log.report(db, 34, 28)).to.equal(true);
        for (const gap of [60000, 120000, 240000, 480000, 960000, 1920000, 3600000, 3600000]) {
            await clock.tickAsync(gap - 1);
            expect(await log.report(db, 34, 28)).to.equal(false);
            await clock.tickAsync(1);
            expect(await log.report(db, 34, 28)).to.equal(true);
        }
        expect(logger.warn.callCount).to.equal(9);
    });

    it('warns once about an all-NULL block and then no more than hourly', async function () {
        clock = sinon.useFakeTimers({ now: 0, toFake: ['Date'] });
        const logger = { warn: sinon.spy() };
        const db = { countCapabilitySnapshotChainIdStamps: sinon.stub().resolves([{ rows_total: 1, rows_null: 1 }]) };
        const log = createMissLog({ logger });

        expect(await log.report(db, 34, 28)).to.equal(true);
        expect(logger.warn.firstCall.args[0]).to.include('all 1 row(s) have NULL btc_chain_id and cannot be ' +
            'checkpointed on a non-regtest network');
        await clock.tickAsync(3599999);
        expect(await log.report(db, 34, 28)).to.equal(false);
        await clock.tickAsync(1);
        expect(await log.report(db, 34, 28)).to.equal(true);
        expect(logger.warn.callCount).to.equal(2);
    });

    it('never throws when the count is unavailable or fails', async function () {
        const logger = { warn: sinon.spy() };
        const log = createMissLog({ logger, now: () => 0 });
        expect(await log.report({}, 34, 28)).to.equal(true);
        expect(logger.warn.firstCall.args[0]).to.match(/capability_snapshots at that block: unknown$/);
        const failing = { countCapabilitySnapshotChainIdStamps: sinon.stub().rejects(new Error('down')) };
        expect(await log.report(failing, 50, 44)).to.equal(false);
    });
});
