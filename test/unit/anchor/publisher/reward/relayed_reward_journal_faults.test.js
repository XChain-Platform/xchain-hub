'use strict';

// Copyright © 2025-2026 Dankest, LLC
// Based on XChain Platform by Dankest, LLC - https://dankest.llc
//
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// This file is part of XChain Platform. Licensed under the GNU Affero
// General Public License v3.0 or later; see LICENSE.md. A commercial
// license (without AGPL source-disclosure terms) is available -
// contact legal@dankest.llc.
//
// The reward journal when its database misbehaves: a read that fails, a read that never
// settles, and a crash while a dropped entry's row is being replaced.

const { expect } = require('chai');
const sinon      = require('sinon');
const arMod      = require('../../../../../src/consensus/gates/anchor_reward_gate.js');
const F          = require('../../../../helpers/reward_relay_federation.js');

const { GENUINE_TXID, keyOf, queued, queuedTxids, relay } = F;
const READ_LIMIT_MS = 10000;

const settle  = () => new Promise(resolve => setImmediate(resolve));
const written = fed => Promise.all(fed.pub.rewardJournalWrites().values());
const saved   = fed => [...fed.store.state.values()].map(v => JSON.parse(v).entry);
const fanOuts = fed => fed.sent.filter(m => m.type === 'XANCREWARD').length;
// The attacker relays this hub's own reward, batch 7, under the genuine txid.
const relayOwn = fed => relay(fed, fed.attackers[0], GENUINE_TXID, { publisher: keyOf(fed.self), round_reference: 7 });

function withDeriveGate() {
    beforeEach(() => sinon.stub(arMod, 'isAnchorRewardDeriveActive').returns(true));
    afterEach(() => sinon.restore());
}

// A hub that saved its own publish and was then restarted, before its journal is read.
async function restartedWithSavedPublish() {
    const fed = F.makeFederation();
    fed.pub.deferRewardAttestation(F.localEntry(fed, GENUINE_TXID));
    await F.restart(fed);
    fed.pub._deferredRewardAttest.clear();
    fed.pub._rewardJournalRestored = false;
    return fed;
}

function failReads(fed) {
    let reads = 0;
    fed.store.beforeRead = async () => { reads += 1; throw new Error('read failed'); };
    return () => reads;
}

describe('StateAnchorPublisher: a relay while the reward journal cannot be read', () => {
    withDeriveGate();

    it('is refused, and the saved publish keeps its row and its fan-out', async () => {
        const fed = await restartedWithSavedPublish();
        const before = [...fed.store.state.values()];
        failReads(fed);
        await relayOwn(fed);
        await written(fed);
        expect(queued(fed.pub)).to.have.length(0);
        expect([...fed.store.state.values()]).to.deep.equal(before);
        fed.store.beforeRead = null;
        await F.drainGenuine(fed);
        expect(fanOuts(fed)).to.equal(1);
    });

    it('starts no read of its own after one failed, so a flood is not one table scan each', async () => {
        const fed = await restartedWithSavedPublish();
        const reads = failReads(fed);
        for (let n = 0; n < 50; n++) await relayOwn(fed);
        expect(reads()).to.equal(1);
    });

    it('is accepted again once the drain has read the journal', async () => {
        const fed = await restartedWithSavedPublish();
        failReads(fed);
        await relay(fed, fed.honest, GENUINE_TXID);
        expect(queued(fed.pub)).to.have.length(0);
        fed.store.beforeRead = null;
        await fed.pub.drainDeferredRewardAttest();
        await relay(fed, fed.honest, GENUINE_TXID);
        expect(queued(fed.pub).map(e => e.roundReference)).to.deep.equal([7, 42]);
    });
});

describe('StateAnchorPublisher: a local publish while the reward journal cannot be read', () => {
    withDeriveGate();

    it('is queued and stored', async () => {
        const fed = F.makeFederation();
        failReads(fed);
        expect(await fed.pub.deferRewardAttestation(F.localEntry(fed, GENUINE_TXID))).to.equal(true);
        expect(queuedTxids(fed.pub)).to.deep.equal([GENUINE_TXID]);
        expect(saved(fed).map(e => e.federate)).to.deep.equal([true]);
    });

    it('does not overwrite the saved row, whose age stands once the journal is read', async () => {
        const fed = F.makeFederation();
        F.seedOldJournal(fed, 1, { txid: GENUINE_TXID, roundReference: 7, publisher: keyOf(fed.self), federate: true });
        const before = [...fed.store.state.values()];
        failReads(fed);
        await fed.pub.deferRewardAttestation(F.localEntry(fed, GENUINE_TXID));
        expect([...fed.store.state.values()]).to.deep.equal(before);
        fed.store.beforeRead = null;
        await fed.pub.restoreDeferredRewardAttest();
        expect(queued(fed.pub).map(e => e.at)).to.deep.equal([JSON.parse(before[0]).entry.at]);
    });

    it('takes over the saved row of a relayed copy once the journal is read', async () => {
        const fed = F.makeFederation();
        await relayOwn(fed);
        await F.restart(fed);
        fed.pub._deferredRewardAttest.clear();
        fed.pub._rewardJournalRestored = false;
        failReads(fed);
        await fed.pub.deferRewardAttestation(F.localEntry(fed, GENUINE_TXID));
        fed.store.beforeRead = null;
        await fed.pub.restoreDeferredRewardAttest();
        await F.restart(fed);
        await F.drainGenuine(fed);
        expect(fanOuts(fed)).to.equal(1);
    });
});

describe('StateAnchorPublisher: a read of the reward journal that never settles', () => {
    let clock;
    beforeEach(() => {
        sinon.stub(arMod, 'isAnchorRewardDeriveActive').returns(true);
        clock = sinon.useFakeTimers({ now: Date.now(),
            toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    });
    afterEach(() => sinon.restore());

    async function startWithHungRead() {
        const fed = await restartedWithSavedPublish();
        fed.store.beforeRead = () => new Promise(() => {});
        fed.pub.seedArchiveSeqFloor = async () => {};
        fed.pub.subscribeToAnchorSources = () => {};
        const state = { started: false };
        fed.pub.start().then(() => { state.started = true; });
        await clock.tickAsync(READ_LIMIT_MS);
        await settle();
        return { fed, state };
    }

    it('holds start back for the read limit only, then refuses relays', async () => {
        const { fed, state } = await startWithHungRead();
        expect(state.started).to.equal(true);
        let answered = false;
        relayOwn(fed).then(() => { answered = true; });
        await clock.tickAsync(READ_LIMIT_MS);
        expect(answered).to.equal(true);
        expect(queued(fed.pub)).to.have.length(0);
        await fed.pub.stop();
    });

    it('is tried again on the drain timer', async () => {
        const { fed } = await startWithHungRead();
        fed.pub.verifyAnchorOnChain = async () => 'absent';
        fed.store.beforeRead = null;
        await clock.tickAsync(fed.pub.announceRetryMs);
        await settle();
        expect(queuedTxids(fed.pub)).to.deep.equal([GENUINE_TXID]);
        await fed.pub.stop();
    });
});

describe('StateAnchorPublisher: a crash while a dropped reward is stored again', () => {
    withDeriveGate();

    // Hold a statement of the journal until release() is called.
    function hold(store, hook) {
        let release;
        const gate = new Promise(resolve => { release = resolve; });
        store[hook] = () => gate;
        return () => { store[hook] = null; release(); };
    }

    // The queue a hub finds when this one stops now, over the rows stored so far.
    async function afterCrash(fed) {
        const later = Object.assign({}, fed, { store: { state: new Map(fed.store.state), inserts: [] } });
        F.startHub(later);
        await later.pub.restoreDeferredRewardAttest();
        return queuedTxids(later.pub);
    }

    it('finds the row when the reward is relayed again at once, as nothing is deleted first', async () => {
        const fed = F.makeFederation();
        await relay(fed, fed.attackers[0], GENUINE_TXID);
        await written(fed);
        const releaseWrite = hold(fed.store, 'beforeWrite');
        const dropped = fed.pub.dropDeferredRewardAttest([...fed.pub._deferredRewardAttest.keys()][0]);
        await relay(fed, fed.honest, GENUINE_TXID);
        for (let n = 0; n < 5; n++) await settle();
        expect(await afterCrash(fed)).to.deep.equal([GENUINE_TXID]);
        releaseWrite();
        await dropped;
        await written(fed);
        await settle();
        expect(queued(fed.pub).map(e => e.relayers)).to.deep.equal([[keyOf(fed.honest)]]);
        expect(await afterCrash(fed)).to.deep.equal([GENUINE_TXID]);
    });

    it('never finds the reward queued without a row when its delete was already sent', async () => {
        const fed = F.makeFederation();
        await relay(fed, fed.attackers[0], GENUINE_TXID);
        await written(fed);
        const releaseDelete = hold(fed.store, 'beforeDelete');
        const dropped = fed.pub.dropDeferredRewardAttest([...fed.pub._deferredRewardAttest.keys()][0]);
        for (let n = 0; n < 3; n++) await settle();
        const releaseWrite = hold(fed.store, 'beforeWrite');
        await relay(fed, fed.honest, GENUINE_TXID);
        releaseDelete();
        await dropped;
        for (let n = 0; n < 3; n++) await settle();
        expect(queuedTxids(fed.pub)).to.deep.equal(await afterCrash(fed));
        releaseWrite();
        for (let n = 0; n < 3; n++) await settle();
        expect(queuedTxids(fed.pub)).to.deep.equal([GENUINE_TXID]);
        expect(await afterCrash(fed)).to.deep.equal([GENUINE_TXID]);
    });
});
