'use strict';

// Copyright © 2025-2026 Dankest, LLC
// Based on XChain Platform by Dankest, LLC - https://dankest.llc
//
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// This file is part of XChain Platform. Licensed under the GNU Affero
// General Public License v3.0 or later; see LICENSE.md.

const sinon = require('sinon');
const { expect } = require('chai');
const Consensus = require('../../../../src/consensus/pbft');
const { createMockHub } = require('../../../helpers/mockHub');
const { VALIDATORS_4, makeFederationSnapshot } = require('../../../helpers/fixtures');
const { waitUntil } = require('../../../helpers/waitUntil');
const BLOCK = 800000;
function node(me) {
    const hub = createMockHub({ network: 'mainnet' });
    const peers = hub.getPeerManager();
    const c = new Consensus(hub);
    c.setValidatorSet(VALIDATORS_4);
    peers.validatorAddr = me.addr;
    hub.getIdentity = () => ({ getPubkeyHex: () => me.pubkey, sign: () => 'sig' });
    const snapshot = makeFederationSnapshot(VALIDATORS_4, BLOCK);
    hub.capabilitySnapshot = { getActiveValidatorSnapshot: sinon.stub().resolves(snapshot),
        getActiveWeightSnapshot: sinon.stub().resolves(snapshot), getQuorum: sinon.stub().returns(3) };
    hub.resolveBtcLatestBlock.resolves(BLOCK);
    c.lastAppliedSeq = 5; c.seq = 5;
    return { hub, peers, c };
}
describe('Consensus two-instance NEW_VIEW admission', function () {
    it('Byzantine NEW_VIEW to the follower only; real propose() envelope from the view-0 leader', async function () {
        const L0 = VALIDATORS_4[6 % 4], V = VALIDATORS_4[(6 + 1) % 4];
        const F = VALIDATORS_4.find(v => v !== L0 && v !== V);
        const p = node(L0), f = node(F);
        const pending = p.c.propose({ z: 1 }).catch(e => e.message);
        try {
            await waitUntil(() => p.peers.broadcast.calledWith('PBFT_PRE_PREPARE'), { label: 'leader proposal' });
            const call = p.peers.broadcast.getCalls().find(k => k.args[0] === 'PBFT_PRE_PREPARE');
            const env = { sender: L0.addr, sig_pubkey: L0.pubkey, data: call.args[1] };
            await f.c.handleNewView({ sender: V.addr, sig_pubkey: V.pubkey, data: { seq: 6, view: 1 } });
            await f.c.handlePrePrepare(env);
            const prepared = f.peers.broadcast.getCalls().some(k => k.args[0] === 'PBFT_PREPARE' && k.args[1].seq === 6);
            expect(env.data.view).to.equal(0);
            expect(f.c.pendingProposals.has(6), 'follower opened the real proposal').to.equal(true);
            expect(prepared, 'follower broadcast PREPARE').to.equal(true);
        } finally {
            await p.c.stop();
            await f.c.stop();
            await pending;
        }
    });
    it('missing btcBlockHeight on a future-view PRE_PREPARE (mainnet)', async function () {
        const V = VALIDATORS_4[(7 + 1) % 4];
        const f = node(VALIDATORS_4.find(v => v !== V));
        const cfg = { q: 1 };
        const env = { sender: V.addr, sig_pubkey: V.pubkey, data: { seq: 7, view: 1, config: cfg, configDigest: f.c.digest(cfg) } };
        try {
            await f.c.handlePrePrepare(env);
            expect(f.c.isFederated()).to.equal(true);
            expect(f.c.pendingProposals.has(7)).to.equal(false);
            expect(f.c.futurePrePrepares ? f.c.futurePrePrepares.size : 0).to.equal(0);
        } finally {
            await f.c.stop();
        }
    });
});
