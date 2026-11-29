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
    makePublisher,
    readJsonl,
    cleanupPublisherBatch
} = require('../batch/oracle_publisher_batch.test.js');

function entry(round) {
    return {
        round,
        batch: { windowIndex: round, firstRound: round, lastRound: round, rounds: [round] },
        wire: 'wire-' + round
    };
}

function heldResult(value) {
    let enter, release;
    const entered = new Promise(resolve => { enter = resolve; });
    const held = new Promise(resolve => { release = resolve; });
    return { entered, release, run: async () => { enter(); await held; return value; } };
}

async function queuedPublisher() {
    const h = makePublisher();
    await h.p.start();
    h.p.enqueueWindowBatch(1, [entry(1)]);
    h.p.enqueueWindowBatch(2, [entry(2)]);
    return h;
}

describe('OraclePublisher stop during a publish pass', function () {
    afterEach(function () {
        cleanupPublisherBatch();
    });

    it('leaves the queue untouched when already stopped', async function () {
        const h = await queuedPublisher();
        const before = readJsonl(h.queuePath);
        const balance = sinon.spy(h.p, 'checkBalance');
        h.p.stop();

        await h.p.processQueueInner();

        expect(balance.called).to.equal(false);
        expect(readJsonl(h.queuePath)).to.deep.equal(before);
    });

    it('does not publish after stop interrupts the balance read', async function () {
        const h = await queuedPublisher();
        const before = readJsonl(h.queuePath);
        const balance = heldResult(10);
        sinon.stub(h.p, 'checkBalance').callsFake(balance.run);
        const publish = sinon.spy(h.p, 'publishQueueEntry');
        const pass = h.p.processQueueInner();
        await balance.entered;
        h.p.stop();
        balance.release();
        await pass;

        expect(publish.called).to.equal(false);
        expect(readJsonl(h.queuePath)).to.deep.equal(before);
    });

    it('keeps unprocessed entries queued when stop lands between entries', async function () {
        const h = await queuedPublisher();
        const before = readJsonl(h.queuePath);
        sinon.stub(h.p, 'checkBalance').resolves(10);
        sinon.stub(h.p, 'deferForNoConfirmedUtxo').resolves(false);
        const first = heldResult(null);
        const publish = sinon.stub(h.p, 'publishQueueEntry').callsFake(async (queued, state) => {
            state.remaining.push(queued);
            await first.run();
        });
        const pass = h.p.processQueueInner();
        await first.entered;
        h.p.stop();
        first.release();
        await pass;

        expect(publish.callCount).to.equal(1);
        expect(readJsonl(h.queuePath)).to.deep.equal(before);
    });
});
