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
const BLOCK = 800000;

function setup(state, network) {
    state.hub = createMockHub({ network });
    state.peers = state.hub.getPeerManager();
    state.consensus = new Consensus(state.hub);
    state.consensus.setValidatorSet(VALIDATORS_4);
    state.peers.validatorAddr = VALIDATORS_4[0].addr;
    const snapshot = makeFederationSnapshot(VALIDATORS_4, BLOCK);
    state.hub.capabilitySnapshot = {
        getActiveValidatorSnapshot: sinon.stub().resolves(snapshot),
        getActiveWeightSnapshot: sinon.stub().resolves(snapshot),
        getQuorum: sinon.stub().returns(3)
    };
    state.hub.resolveBtcLatestBlock.resolves(BLOCK);
}

async function teardown(state) {
    await state.consensus.stop();
    sinon.restore();
}

function pp(state, seq, view, signer, config) {
    config = config || { s: seq };
    return { sender: signer.addr, sig_pubkey: signer.pubkey,
        data: { seq, view, config, configDigest: state.consensus.digest(config), btcBlockHeight: BLOCK } };
}

function registerNewViewCases(state) {
    const consensus = () => state.consensus;
    const peers = () => state.peers;

    it('one Byzantine leader-of-(6,1) NEW_VIEW with no quorum, then honest (6,0) proposal', async function () {
        const V = VALIDATORS_4[(6 + 1) % 4];
        await consensus().handleNewView({ sender: V.addr, sig_pubkey: V.pubkey, data: { seq: 6, view: 1 } });
        const honest = VALIDATORS_4[(6 + 0) % 4];
        peers().broadcast.resetHistory();
        await consensus().handlePrePrepare(pp(state, 6, 0, honest));
        expect(peers().broadcast.calledWith('PBFT_PREPARE', sinon.match({ seq: 6 }))).to.equal(true);
        expect(consensus().pendingProposals.has(6), 'honest view-0 proposal for seq 6 accepted').to.equal(true);
    });

    it('one Byzantine validator certifies seqs 6..69 ahead, honest view-0 proposals for them', async function () {
        const V = VALIDATORS_4[3];
        for (let s = 6; s < 70; s++) {
            let v = consensus().view;
            while ((s + v) % 4 !== 3) v++;
            await consensus().handleNewView({ sender: V.addr, sig_pubkey: V.pubkey, data: { seq: s, view: v } });
        }
        let accepted = 0, total = 0;
        for (let s = 6; s < 70; s++) {
            const honest = VALIDATORS_4[s % 4];
            if (honest === V) continue;
            total++;
            await consensus().handlePrePrepare(pp(state, s, 0, honest));
            if (consensus().pendingProposals.has(s)) accepted++;
        }
        expect(total).to.equal(48);
        expect(accepted).to.equal(48);
        expect(peers().broadcast.getCalls().filter(call => call.args[0] === 'PBFT_PREPARE')).to.have.length(48);
    });

    it('accepts Byzantine leader-of-(6,1) NEW_VIEW then its own (6,1) PRE_PREPARE', async function () {
        const V = VALIDATORS_4[(6 + 1) % 4];
        await consensus().handleNewView({ sender: V.addr, sig_pubkey: V.pubkey, data: { seq: 6, view: 1 } });
        await consensus().handlePrePrepare(pp(state, 6, 1, V));
        expect(consensus().pendingProposals.get(6).view).to.equal(1);
    });
}

function registerNewViewAdmissionCases(network) {
    const state = {};
    beforeEach(() => setup(state, network));
    afterEach(() => teardown(state));
    registerNewViewCases(state);
}

for (const network of ['mainnet', 'testnet']) {
    describe('Consensus NEW_VIEW admission (' + network + ')',
        registerNewViewAdmissionCases.bind(null, network));
}
