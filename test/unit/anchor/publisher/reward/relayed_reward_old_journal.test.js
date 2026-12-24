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
// The deferred reward queue across an upgrade and a restart: rows an older version
// journaled without a sender, and this hub's own publishes, against hostile relays.

const { expect } = require('chai');
const sinon      = require('sinon');
const arMod      = require('../../../../../src/consensus/gates/anchor_reward_gate.js');
const F          = require('../../../../helpers/reward_relay_federation.js');

const { GENUINE_TXID, keyOf, inventedTxid, queued, queuedTxids, relay, flood } = F;
const LOCAL_TXID = 'cd'.repeat(32);

function withDeriveGate() {
    beforeEach(() => sinon.stub(arMod, 'isAnchorRewardDeriveActive').returns(true));
    afterEach(() => sinon.restore());
}

describe('StateAnchorPublisher: rows an older version journaled without a sender', function () {
    this.timeout(20000);
    withDeriveGate();

    for (const queueMax of [5, 500]) for (const attackers of [1, 2, 3])
        it('survive a flood: ' + attackers + ' attacker(s), queue of ' + queueMax, async () => {
            const fed = F.makeFederation({ attackers, queueMax });
            const old = F.seedOldJournal(fed, queueMax - 2);
            await F.restart(fed);
            await flood(fed, 20);
            await relay(fed, fed.honest, GENUINE_TXID);
            await F.restart(fed);
            await flood(fed, 20, 5000);
            expect(queuedTxids(fed.pub)).to.include.members([...old, GENUINE_TXID]);
            expect(queued(fed.pub).length).to.equal(queueMax);
        });

    it('stay protected after an attacker relays the same reward and txid', async () => {
        const fed = F.makeFederation({ attackers: 2 });
        const old = F.seedOldJournal(fed, 3);
        await F.restart(fed);
        for (const attacker of fed.attackers) for (let n = 0; n < 3; n++)
            await relay(fed, attacker, old[n], { round_reference: 1000 + n });
        await flood(fed, 20);
        expect(queuedTxids(fed.pub)).to.include.members(old);
    });

    it('refuse a relay while they fill the queue, and only until they expire', async () => {
        const fed = F.makeFederation();
        const clock = sinon.useFakeTimers({ now: Date.now(), toFake: ['Date'] });
        F.seedOldJournal(fed, 5, { at: Date.now() + 1e9, publisher: keyOf(fed.attackers[0]) });
        await F.restart(fed);
        await relay(fed, fed.honest, GENUINE_TXID);
        expect(queuedTxids(fed.pub)).to.not.include(GENUINE_TXID);
        clock.tick(fed.pub.announceRetryTtlMs - 1000);
        for (const e of queued(fed.pub))
            await relay(fed, fed.attackers[0], e.txid, { publisher: e.publisher, round_reference: e.roundReference });
        clock.tick(2000);
        await relay(fed, fed.honest, GENUINE_TXID);
        expect(queuedTxids(fed.pub)).to.include(GENUINE_TXID);
        expect(queued(fed.pub).length).to.equal(5);
    });

    it('make room for a reward this hub publishes', async () => {
        const fed = F.makeFederation();
        F.seedOldJournal(fed, 5);
        await F.restart(fed);
        fed.pub.deferRewardAttestation(F.localEntry(fed, LOCAL_TXID));
        await flood(fed, 20);
        expect(queuedTxids(fed.pub)).to.include(LOCAL_TXID);
        expect(queued(fed.pub).length).to.equal(5);
    });
});

describe('StateAnchorPublisher: relays never cost this hub its own publish', () => {
    withDeriveGate();

    it('keeps the fan-out of a reward an attacker relayed before this hub queued it', async () => {
        const fed = F.makeFederation({ attackers: 3 });
        const mine = { publisher: keyOf(fed.self), round_reference: 7 };
        await relay(fed, fed.attackers[0], GENUINE_TXID, mine);
        fed.pub.deferRewardAttestation(F.localEntry(fed, GENUINE_TXID));
        await flood(fed, 20);
        await F.restart(fed);
        await F.drainGenuine(fed);
        expect(fed.sent.filter(m => m.type === 'XANCREWARD')).to.have.length(1);
    });

    it('keeps the fan-out when this hub queues the reward while a drain is judging the relay', async () => {
        const fed = F.makeFederation();
        await relay(fed, fed.attackers[0], GENUINE_TXID, { publisher: keyOf(fed.self), round_reference: 7 });
        fed.pub.verifyAnchorOnChain = async () => {
            fed.pub.deferRewardAttestation(F.localEntry(fed, GENUINE_TXID));
            return 'verified';
        };
        fed.pub.drainBindingVerdict = async () => 'verified';
        await fed.pub.drainDeferredRewardAttest();
        await F.drainGenuine(fed);
        expect(fed.sent.filter(m => m.type === 'XANCREWARD')).to.have.length(1);
    });

    it('keeps a saved publish that an attacker relays before the journal is read', async () => {
        const fed = F.makeFederation();
        fed.pub.deferRewardAttestation(F.localEntry(fed, GENUINE_TXID));
        await Promise.all(fed.pub.rewardJournalWrites().values());
        const later = F.makeFederation();
        Object.assign(later, { store: fed.store, self: fed.self, members: [fed.self, later.honest, ...later.attackers] });
        await F.restart(Object.assign(later, { pub: fed.pub }));
        later.pub._deferredRewardAttest.clear();
        later.pub._rewardJournalRestored = false;
        await relay(later, later.attackers[0], GENUINE_TXID, { publisher: keyOf(fed.self), round_reference: 7 });
        await F.restart(later);
        await F.drainGenuine(later);
        expect(later.sent.filter(m => m.type === 'XANCREWARD')).to.have.length(1);
    });

    it('keeps the saved row of a txid that is dropped and at once relayed again', async () => {
        const fed = F.makeFederation();
        await relay(fed, fed.attackers[0], GENUINE_TXID);
        let release;
        fed.store.beforeDelete = () => new Promise(resolve => { release = resolve; });
        const [key] = fed.pub._deferredRewardAttest.keys();
        const dropped = fed.pub.dropDeferredRewardAttest(key);
        while (!release) await new Promise(resolve => setImmediate(resolve));   // until the delete is sent
        await relay(fed, fed.honest, GENUINE_TXID);
        await new Promise(resolve => setImmediate(resolve));
        fed.store.beforeDelete = null;
        release();
        await dropped;
        await F.restart(fed);
        expect(queuedTxids(fed.pub)).to.deep.equal([GENUINE_TXID]);
    });
});
