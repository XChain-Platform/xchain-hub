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
// Several oracle_publish members replaying genuine reward quorums together must not
// cost an honest publisher its place in the deferred reward queue.

const { expect } = require('chai');
const sinon      = require('sinon');
const arMod      = require('../../../../../src/consensus/gates/anchor_reward_gate.js');
const F          = require('../../../../helpers/reward_relay_federation.js');

const { GENUINE_TXID, keyOf, inventedTxid, queued, queuedTxids, relay, flood } = F;
const SIZES = [5, 500];
const COALITIONS = [1, 2, 3];
const written = fed => fed.store.inserts.map(p => p[8]);

function withDeriveGate() {
    beforeEach(() => sinon.stub(arMod, 'isAnchorRewardDeriveActive').returns(true));
    afterEach(() => sinon.restore());
}

describe('StateAnchorPublisher: invented txids never stop the genuine one', function () {
    this.timeout(20000);
    withDeriveGate();

    for (const queueMax of SIZES) for (const attackers of COALITIONS) {
        const label = attackers + ' attacker(s), queue of ' + queueMax;

        it('accepts and writes a genuine txid that arrives after the flood: ' + label, async () => {
            const fed = F.makeFederation({ attackers, queueMax });
            await flood(fed, queueMax + 10);
            await relay(fed, fed.honest, GENUINE_TXID);
            expect(queuedTxids(fed.pub)).to.include(GENUINE_TXID);
            expect(queued(fed.pub).length).to.equal(queueMax);
            await F.drainGenuine(fed);
            expect(written(fed)).to.deep.equal([GENUINE_TXID]);
        });

        it('keeps a genuine txid through a flood, a restart and a second flood: ' + label, async () => {
            const fed = F.makeFederation({ attackers, queueMax });
            await relay(fed, fed.honest, GENUINE_TXID);
            await flood(fed, queueMax + 10);
            await F.restart(fed);
            await flood(fed, queueMax + 10, 5000);
            expect(queued(fed.pub).length).to.equal(queueMax);
            await F.drainGenuine(fed);
            expect(written(fed)).to.deep.equal([GENUINE_TXID]);
        });

        it('accepts a genuine txid that arrives after a flood and a restart: ' + label, async () => {
            const fed = F.makeFederation({ attackers, queueMax });
            await flood(fed, queueMax + 10);
            await F.restart(fed);
            await relay(fed, fed.honest, GENUINE_TXID);
            await flood(fed, 10, 5000);
            await F.drainGenuine(fed);
            expect(written(fed)).to.deep.equal([GENUINE_TXID]);
        });
    }
});

describe('StateAnchorPublisher: the genuine txid is accepted whoever sent it first', () => {
    withDeriveGate();

    for (const attackers of COALITIONS) {
        const label = attackers + ' attacker(s)';

        it('from a member that is not the publisher, after the flood: ' + label, async () => {
            const fed = F.makeFederation({ attackers });
            const bystander = fed.honest;
            fed.members.push(fed.honest = F.makeFederation().honest);
            await flood(fed, 20);
            await relay(fed, bystander, GENUINE_TXID);
            expect(queuedTxids(fed.pub)).to.include(GENUINE_TXID);
        });

        it('from an attacker that flooded first: ' + label, async () => {
            const fed = F.makeFederation({ attackers });
            await flood(fed, 20);
            await relay(fed, fed.attackers[0], GENUINE_TXID);
            expect(queuedTxids(fed.pub)).to.include(GENUINE_TXID);
        });

        it('from an attacker with the wrong checkpoint, then from the publisher: ' + label, async () => {
            const fed = F.makeFederation({ attackers });
            await relay(fed, fed.attackers[0], GENUINE_TXID, { chain: 'LTC' });
            await relay(fed, fed.honest, GENUINE_TXID);
            await flood(fed, 20);
            await F.restart(fed);
            expect(queuedTxids(fed.pub).filter(t => t === GENUINE_TXID), 'one shared entry').to.have.length(1);
            await F.drainGenuine(fed);
            expect(written(fed)).to.deep.equal([GENUINE_TXID]);
        });
    }

    it('gives the publisher a full lifetime when an attacker sent the txid hours earlier', async () => {
        const fed = F.makeFederation();
        const clock = sinon.useFakeTimers({ now: Date.now(), toFake: ['Date'] });
        await relay(fed, fed.attackers[0], GENUINE_TXID);
        clock.tick(fed.pub.announceRetryTtlMs - 1000);
        await relay(fed, fed.honest, GENUINE_TXID);
        clock.tick(60000);
        await F.drainGenuine(fed);
        expect(written(fed)).to.deep.equal([GENUINE_TXID]);
    });
});

describe('StateAnchorPublisher: a coalition with many genuine rewards leaves room', function () {
    this.timeout(20000);
    withDeriveGate();

    // Old genuine rewards of any age pass every check, so distinct rewards are free to an attacker.
    async function fillWithDistinct(fed, count, over = () => ({})) {
        for (let n = 0; n < count; n++) {
            const sender = fed.attackers[n % fed.attackers.length];
            await relay(fed, sender, inventedTxid(n), { round_reference: 10000 + n, ...over(sender) });
        }
    }

    for (const queueMax of SIZES) for (const attackers of COALITIONS) {
        const label = attackers + ' attacker(s), queue of ' + queueMax;

        it('admits every reward of an honest publisher over replayed ones: ' + label, async () => {
            const fed = F.makeFederation({ attackers, queueMax });
            await fillWithDistinct(fed, queueMax);
            for (let n = 0; n < queueMax; n++) await relay(fed, fed.honest, inventedTxid(20000 + n), { round_reference: n });
            await fillWithDistinct(fed, attackers * 3);
            expect(queued(fed.pub).filter(e => e.roundReference < 10000)).to.have.length(queueMax);
        });

        it('keeps an equal share for it when the attackers are publishers too: ' + label, async () => {
            const fed = F.makeFederation({ attackers, queueMax });
            const asPublisher = sender => ({ publisher: keyOf(sender) });
            const share = Math.floor(queueMax / (attackers + 1));
            await fillWithDistinct(fed, queueMax, asPublisher);
            for (let n = 0; n < share; n++) await relay(fed, fed.honest, inventedTxid(20000 + n), { round_reference: n });
            await fillWithDistinct(fed, queueMax, asPublisher);
            expect(queued(fed.pub).filter(e => e.publisher === keyOf(fed.honest))).to.have.length(share);
            expect(queued(fed.pub).length).to.equal(queueMax);
        });
    }

    it('admits the next honest reward into a balanced queue', async () => {
        const fed = F.makeFederation({ attackers: 2, queueMax: 500 });
        for (let n = 0; n < 166; n++) await relay(fed, fed.honest, inventedTxid(20000 + n), { round_reference: n });
        await fillWithDistinct(fed, 334);
        await relay(fed, fed.honest, GENUINE_TXID);
        expect(queuedTxids(fed.pub)).to.include(GENUINE_TXID);
        expect(queued(fed.pub).filter(e => e.publisher === keyOf(fed.honest) && e.roundReference < 10000)).to.have.length(167);
    });
});

describe('StateAnchorPublisher: a publisher cannot launder or lose txids', () => {
    withDeriveGate();

    it('holds a hostile publisher to the bound on txids an accomplice relayed first', async () => {
        const fed = F.makeFederation({ attackers: 2 });
        const [accomplice, publisher] = fed.attackers;
        const own = { publisher: keyOf(publisher) };
        for (let n = 0; n < 12; n++) {
            await relay(fed, accomplice, inventedTxid(n), own);
            await relay(fed, publisher, inventedTxid(n), own);
        }
        for (const round of [1, 2, 3]) await relay(fed, fed.honest, inventedTxid(500 + round), { round_reference: round });
        expect(queued(fed.pub).filter(e => e.publisher === keyOf(fed.honest))).to.have.length(3);
    });

    it('keeps both txids of a publisher that sent its anchor twice', async () => {
        const fed = F.makeFederation({ attackers: 3 });
        const resent = 'cd'.repeat(32);
        await relay(fed, fed.honest, resent);
        await flood(fed, 20);
        await relay(fed, fed.honest, GENUINE_TXID);
        await flood(fed, 20, 5000);
        await F.restart(fed);
        await flood(fed, 20, 6000);
        expect(queuedTxids(fed.pub)).to.include.members([resent, GENUINE_TXID]);
    });
});
