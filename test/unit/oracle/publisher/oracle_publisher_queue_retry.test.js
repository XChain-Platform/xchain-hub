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

const {
    sinon,
    expect,
    utxo,
    queueEntry,
    makePublisher,
    seedQueue,
    readJsonl,
    cleanupPublisherConfirmation
} = require('./oracle_publisher_confirmation.test.js');

function registerQueueRecoveryTests() {
    it('publishes a signed wire after an unreadable balance recovers', async function () {
        let h = makePublisher();
        seedQueue(h, [queueEntry(5)]);
        h.p.setBalanceHook(async () => null);
        await h.p.processQueue();
        expect(h.broadcasts).to.have.length(0);
        expect(readJsonl(h.queuePath)).to.have.length(1);

        h.p.setBalanceHook(async () => 150);
        expect(await h.p.runQueueRetryTick()).to.equal(true);
        expect(h.broadcasts).to.have.length(1);
        expect(readJsonl(h.queuePath)).to.have.length(0);
    });

    it('publishes after a confirmed output becomes available', async function () {
        let h = makePublisher({ utxos: [utxo('a1'.repeat(32), 0)] });
        seedQueue(h, [queueEntry(6)]);
        await h.p.processQueue();
        expect(h.broadcasts).to.have.length(0);

        h.encoder.serve([utxo('a1'.repeat(32), 1)]);
        expect(await h.p.runQueueRetryTick()).to.equal(true);
        expect(h.broadcasts).to.have.length(1);
        expect(readJsonl(h.queuePath)).to.have.length(0);
    });

    it('does not read balance or broadcast when the durable queue is empty', async function () {
        let h = makePublisher();
        let balance = sinon.stub().resolves(150);
        h.p.setBalanceHook(balance);
        expect(await h.p.runQueueRetryTick()).to.equal(false);
        expect(balance.called).to.equal(false);
        expect(h.broadcasts).to.have.length(0);
    });
}

function registerQueueSchedulingTests() {
    it('does not spend the assembly attempt budget on retry-timer failures', async function () {
        let h = makePublisher();
        let entry = queueEntry(8);
        seedQueue(h, [entry]);
        h.p.setBalanceHook(async () => 150);
        let broadcast = sinon.stub().callsFake(async () => {
            let error = new Error('get_utxos timeout');
            error.oraclePreSend = true;
            throw error;
        });
        h.p.setBroadcastHook(broadcast);

        for (let i = 0; i <= h.p.maxAttempts; i++) await h.p.runQueueRetryTick();

        let queued = readJsonl(h.queuePath);
        expect(queued).to.have.length(1);
        expect(queued[0].attempts).to.equal(entry.attempts);
        expect(readJsonl(h.deadLetterPath)).to.have.length(0);
        expect(broadcast.callCount).to.equal(h.p.maxAttempts + 1);
        expect(h.broadcasts).to.have.length(0);
    });

    it('serializes a retry behind an in-flight window assembly', async function () {
        let h = makePublisher();
        sinon.stub(h.p, 'readQueue').returns([queueEntry(7)]);
        let process = sinon.stub(h.p, 'processQueue').resolves();
        let release;
        h.p._windowChain = new Promise(resolve => { release = resolve; });

        let tick = h.p.runQueueRetryTick();
        await new Promise(resolve => setImmediate(resolve));
        expect(process.called).to.equal(false);
        release();
        expect(await tick).to.equal(true);
        expect(process.calledOnce).to.equal(true);
    });

    it('supports disabling the timer and clears an armed timer on stop', async function () {
        let disabled = makePublisher({ cfg: { ORACLE_PUBLISH_QUEUE_RETRY_INTERVAL_MS: 0 } });
        await disabled.p.start();
        expect(disabled.p._queueRetryTimer).to.equal(null);

        let enabled = makePublisher({ cfg: { ORACLE_PUBLISH_QUEUE_RETRY_INTERVAL_MS: 60000 } });
        await enabled.p.start();
        expect(enabled.p._queueRetryTimer).to.not.equal(null);
        enabled.p.stop();
        expect(enabled.p._queueRetryTimer).to.equal(null);
    });
}

describe('OraclePublisher independent queue retry', function () {
    afterEach(function () {
        cleanupPublisherConfirmation();
    });

    registerQueueRecoveryTests();
    registerQueueSchedulingTests();
});
