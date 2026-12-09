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
const SEQ = 5;

let hub, consensus, peers;

function setup() {
    hub = createMockHub({ network: 'mainnet' });
    peers = hub.getPeerManager();
    consensus = new Consensus(hub);
    consensus.setValidatorSet(VALIDATORS_4);
    peers.validatorAddr = VALIDATORS_4[0].addr;
    const snapshot = makeFederationSnapshot(VALIDATORS_4, BLOCK);
    hub.capabilitySnapshot = {
        getActiveValidatorSnapshot: sinon.stub().resolves(snapshot),
        getActiveWeightSnapshot: sinon.stub().resolves(snapshot),
        getQuorum: sinon.stub().returns(3)
    };
    hub.resolveBtcLatestBlock.resolves(BLOCK);
}

async function teardown() {
    await consensus.stop();
    sinon.restore();
}

function proposal(view = 1, seq = SEQ, signer, config = { x: 1 }) {
    signer = signer || VALIDATORS_4[(seq + view) % 4];
    return {
        sender: signer.addr,
        sig_pubkey: signer.pubkey,
        data: { seq, view, config, configDigest: consensus.digest(config), btcBlockHeight: BLOCK }
    };
}

function announce(view = 1, seq = SEQ, signer) {
    signer = signer || VALIDATORS_4[(seq + view) % 4];
    return consensus.handleNewView({
        sender: signer.addr, sig_pubkey: signer.pubkey, data: { seq, view }
    });
}

function held() {
    return consensus.futurePrePrepares ? [...consensus.futurePrePrepares.values()] : [];
}

async function expectReplay(view = 1, seq = SEQ) {
    await waitUntil(() => peers.broadcast.calledWith('PBFT_PREPARE'), { label: 'certified proposal replay' });
    expect(consensus.pendingProposals.get(seq).view).to.equal(view);
    expect(held().some(entry => entry.seq === seq)).to.equal(false);
}

function stubTestnetGate(isActive) {
    const registry = require('../../../../src/consensus/gate_registry');
    const activeAt = registry.activeAt;
    const gate = 'consensus/pbft/future_view_activation.PBFT_CERTIFIED_VIEW_ACTIVATION';
    sinon.stub(registry, 'activeAt').callsFake((key, network, coin, height, time) => {
        if (key === gate && network === 'testnet') return isActive(height);
        return activeAt(key, network, coin, height, time);
    });
}

const armTestnetAtBlock = () => stubTestnetGate(height => Number.isSafeInteger(height) && height >= BLOCK);
const holdTestnetBelowActivation = () => stubTestnetGate(() => false);

function registerHoldingCases() {

    it('holds a future-view proposal without opening a round or voting', async function () {
        await consensus.handlePrePrepare(proposal());
        expect(consensus.pendingProposals.has(SEQ)).to.equal(false);
        expect(consensus.view).to.equal(0);
        expect(peers.broadcast.called).to.equal(false);
        expect(held()).to.have.length(1);
    });

    it('does not treat a locally initiated view change as certification', async function () {
        consensus.initiateViewChange(SEQ, 3, false, [], null);
        peers.broadcast.resetHistory();
        await consensus.handlePrePrepare(proposal());
        expect(consensus.pendingProposals.has(SEQ)).to.equal(false);
        expect(peers.broadcast.called).to.equal(false);
        expect(held()).to.have.length(1);
    });

    it('replays a held proposal after an authenticated NEW_VIEW at the initiated view', async function () {
        consensus.initiateViewChange(SEQ, 3, false, [], null);
        await consensus.handlePrePrepare(proposal());
        expect(consensus.pendingProposals.has(SEQ)).to.equal(false);
        peers.broadcast.resetHistory();
        await announce();
        await expectReplay();
    });

    it('replays only after the matching view-change quorum', async function () {
        await consensus.handlePrePrepare(proposal());
        consensus.initiateViewChange(SEQ, 3, false, [], null);
        peers.broadcast.resetHistory();
        for (const signer of VALIDATORS_4.slice(1, 3)) {
            consensus.handleViewChange({ sender: signer.addr, sig_pubkey: signer.pubkey, data: { seq: SEQ, view: 1 } });
        }
        expect(consensus.pendingProposals.has(SEQ)).to.equal(false);
        const signer = VALIDATORS_4[3];
        consensus.handleViewChange({ sender: signer.addr, sig_pubkey: signer.pubkey, data: { seq: SEQ, view: 1 } });
        await expectReplay();
    });
}

function registerCapacityCases() {
    it('rejects a non-leader flood before holding and preserves the honest proposal', async function () {
        await consensus.handlePrePrepare(proposal());
        const attacker = VALIDATORS_4[0];
        for (let n = 0; n < 80; n++) {
            await consensus.handlePrePrepare(proposal(1, 100 + n * 4, attacker));
        }
        expect(held()).to.have.length(1);
        expect(held()[0].seq).to.equal(SEQ);
        expect(consensus.pendingProposals.size).to.equal(0);
        await announce();
        await expectReplay();
    });

    it('caps legitimate held proposals per signing key without evicting another leader', async function () {
        await consensus.handlePrePrepare(proposal());
        const attacker = VALIDATORS_4[1];
        for (let n = 0; n < 80; n++) {
            const alias = { ...attacker, addr: 'validator-alias-' + n, pubkey: attacker.pubkey.toUpperCase() };
            await consensus.handlePrePrepare(proposal(1, 100 + n * 4, alias));
        }
        expect(held().filter(entry => entry.seq !== SEQ)).to.have.length(64);
        expect(held().some(entry => entry.seq === SEQ)).to.equal(true);
        await announce();
        await expectReplay();
    });

    it('does not release on an unauthenticated leader or another sequence certificate', async function () {
        await consensus.handlePrePrepare(proposal());
        await announce(1, SEQ, VALIDATORS_4[0]);
        expect(consensus.view).to.equal(0);
        await announce(1, SEQ + 1);
        expect(consensus.pendingProposals.has(SEQ)).to.equal(false);
        expect(held()).to.have.length(1);
        await announce();
        await expectReplay();
    });

    it('drops an equivocated held proposal', async function () {
        await consensus.handlePrePrepare(proposal());
        await consensus.handlePrePrepare(proposal(1, SEQ, null, { x: 2 }));
        peers.broadcast.resetHistory();
        await announce();
        expect(consensus.pendingProposals.has(SEQ)).to.equal(false);
        expect(peers.broadcast.calledWith('PBFT_PREPARE')).to.equal(false);
        expect(held()).to.have.length(0);
    });
}

function registerViewBoundaryCases() {
    it('expires held proposals without replaying them', async function () {
        await consensus.handlePrePrepare(proposal());
        const expired = Date.now() + consensus.timeout + 1;
        sinon.stub(Date, 'now').returns(expired);
        peers.broadcast.resetHistory();
        await announce();
        expect(consensus.pendingProposals.has(SEQ)).to.equal(false);
        expect(peers.broadcast.calledWith('PBFT_PREPARE')).to.equal(false);
        expect(held()).to.have.length(0);
    });

    it('rejects a view beyond the forward window', async function () {
        await consensus.handlePrePrepare(proposal(101));
        expect(consensus.pendingProposals.size).to.equal(0);
        expect(held()).to.have.length(0);
    });

    it('uses the locked snapshot leader when the live population differs', async function () {
        consensus.setValidatorSet(VALIDATORS_4.slice(0, 3));
        await consensus.handlePrePrepare(proposal());
        expect(consensus.pendingProposals.size).to.equal(0);
        expect(held()).to.have.length(1);
    });

    it('keeps view zero available without a view-change proof', async function () {
        await consensus.handlePrePrepare(proposal(0));
        expect(consensus.pendingProposals.get(SEQ).view).to.equal(0);
        expect(peers.broadcast.calledWith('PBFT_PREPARE')).to.equal(true);
    });

    it('prepares the next sequence at view zero after an authenticated NEW_VIEW', async function () {
        await announce(1, SEQ);
        expect(consensus.view).to.equal(1);
        peers.broadcast.resetHistory();
        await consensus.handlePrePrepare(proposal(0, SEQ + 1));
        expect(consensus.pendingProposals.has(SEQ + 1), 'round opened for next sequence').to.equal(true);
        expect(consensus.pendingProposals.get(SEQ + 1).view).to.equal(0);
        expect(peers.broadcast.calledWith('PBFT_PREPARE', sinon.match({ seq: SEQ + 1 }))).to.equal(true);
    });
}

function registerQuorumFloorCases() {
    it('preserves held proposals below another sequence certified view', async function () {
        await consensus.handlePrePrepare(proposal(1, SEQ + 1));
        await announce(2, SEQ);
        expect(held().some(entry => entry.seq === SEQ + 1)).to.equal(true);
        await consensus.handlePrePrepare(proposal(1, SEQ + 2));
        expect(held().some(entry => entry.seq === SEQ + 2)).to.equal(true);
    });

    it('drops held and incoming proposals below their own locally tallied quorum view', async function () {
        await consensus.handlePrePrepare(proposal(1));
        consensus.viewChangeQuorums.set(SEQ, { quorum: 3, weighted: false, validators: [], memberPubkeys: null });
        for (const signer of VALIDATORS_4.slice(1)) {
            consensus.handleViewChange({ sender: signer.addr, sig_pubkey: signer.pubkey, data: { seq: SEQ, view: 2 } });
        }
        expect(held()).to.have.length(0);
        consensus.view = 0;
        await consensus.handlePrePrepare(proposal(1));
        expect(held()).to.have.length(0);
        expect(consensus.pendingProposals.has(SEQ)).to.equal(false);
        expect(peers.broadcast.calledWith('PBFT_PREPARE')).to.equal(false);
    });
    it('preserves lower held views after a NEW_VIEW for the same sequence', async function () {
        await consensus.handlePrePrepare(proposal(1));
        await announce(2);
        expect(held()).to.have.length(1);
        expect(held()[0].view).to.equal(1);
        await consensus.handlePrePrepare(proposal(0));
        expect(consensus.pendingProposals.get(SEQ).view).to.equal(0);
    });

    it('keeps an earlier exact-view release after a higher NEW_VIEW', async function () {
        await announce(1);
        await announce(2);
        await consensus.handlePrePrepare(proposal(1));
        expect(consensus.pendingProposals.get(SEQ).view).to.equal(1);
    });

    it('upgrades a NEW_VIEW release to local quorum staleness at the same view', async function () {
        await consensus.handlePrePrepare(proposal(1));
        await announce(2);
        consensus.viewChangeQuorums.set(SEQ, { quorum: 3, weighted: false, validators: [], memberPubkeys: null });
        for (const signer of VALIDATORS_4.slice(1)) {
            consensus.handleViewChange({ sender: signer.addr, sig_pubkey: signer.pubkey, data: { seq: SEQ, view: 2 } });
        }
        expect(held()).to.have.length(0);
        await announce(3);
        await consensus.handlePrePrepare(proposal(0));
        expect(consensus.pendingProposals.has(SEQ)).to.equal(false);
        await consensus.handlePrePrepare(proposal(0, SEQ + 1));
        expect(consensus.pendingProposals.get(SEQ + 1).view).to.equal(0);
    });
}

function registerUnarmedCases() {
    it('ignores a same-view NEW_VIEW on testnet below its activation', async function () {
        hub.network = 'testnet';
        holdTestnetBelowActivation();
        consensus.view = 1;
        const leader = sinon.spy(consensus, 'leaderAt');
        const certify = sinon.spy(consensus, 'certifyView');
        await announce();
        expect(leader.called).to.equal(false);
        expect(certify.called).to.equal(false);
        expect(consensus.view).to.equal(1);
    });

    it('adopts an advancing NEW_VIEW without certification on testnet below its activation', async function () {
        hub.network = 'testnet';
        holdTestnetBelowActivation();
        const certify = sinon.spy(consensus, 'certifyView');
        await announce();
        expect(consensus.view).to.equal(1);
        expect(certify.called).to.equal(false);
    });

    it('initiates and accepts a view-change quorum without certified-view helpers on testnet below its activation', function () {
        hub.network = 'testnet';
        holdTestnetBelowActivation();
        const prune = sinon.spy(consensus, 'pruneFuturePrePrepares');
        const certify = sinon.spy(consensus, 'certifyView');
        consensus.initiateViewChange(SEQ, 3, false, [], null);
        for (const signer of VALIDATORS_4.slice(1)) {
            consensus.handleViewChange({ sender: signer.addr, sig_pubkey: signer.pubkey, data: { seq: SEQ, view: 1 } });
        }
        expect(consensus.view).to.equal(1);
        expect(consensus.pendingViewChanges.has(1)).to.equal(false);
        expect(prune.called).to.equal(false);
        expect(certify.called).to.equal(false);
    });

    it('preserves legacy testnet behavior below its activation', async function () {
        hub.network = 'testnet';
        holdTestnetBelowActivation();
        await consensus.handlePrePrepare(proposal());
        expect(consensus.pendingProposals.get(SEQ).view).to.equal(1);
        expect(held()).to.have.length(0);
    });

    it('holds a future-view proposal on testnet above its activation', async function () {
        hub.network = 'testnet';
        await consensus.handlePrePrepare(proposal());
        expect(consensus.pendingProposals.has(SEQ)).to.equal(false);
        expect(held()).to.have.length(1);
    });
}

function registerFiniteActivationCases() {
    it('bounds certificates per leader while an honest replay is awaiting its snapshot', async function () {
        await consensus.handlePrePrepare(proposal());
        const replay = announce();
        for (let n = 0; n < 80; n++) announce(1, 100 + n * 4);
        expect(consensus.certifiedViews.size).to.equal(65);
        await replay;
        await expectReplay();
    });
    for (const announceFirst of [false, true]) {
        it('uses a finite registry activation with NEW_VIEW ' + (announceFirst ? 'before' : 'after') + ' the proposal', async function () {
            hub.network = 'testnet';
            armTestnetAtBlock();
            const below = proposal(1, SEQ - 1);
            below.data.btcBlockHeight = BLOCK - 1;
            await consensus.handlePrePrepare(below);
            expect(consensus.pendingProposals.get(SEQ - 1).view).to.equal(1);
            peers.broadcast.resetHistory();
            if (announceFirst) await announce();
            await consensus.handlePrePrepare(proposal());
            if (!announceFirst) {
                expect(consensus.pendingProposals.has(SEQ)).to.equal(false);
                expect(held()).to.have.length(1);
                await announce();
            }
            await expectReplay();
        });
    }
}

function registerRegistryRowCases() {
    it('records a locally tallied quorum when the registry has a finite activation height', async function () {
        hub.network = 'testnet';
        armTestnetAtBlock();
        await consensus.handlePrePrepare(proposal());
        consensus.initiateViewChange(SEQ, 3, false, [], null);
        for (const signer of VALIDATORS_4.slice(1)) {
            consensus.handleViewChange({ sender: signer.addr, sig_pubkey: signer.pubkey, data: { seq: SEQ, view: 1 } });
        }
        await expectReplay();
        expect(consensus.quorumViews.get(SEQ).view).to.equal(1);
    });

    it('arms mainnet and regtest at zero and testnet at BTC 166100', async function () {
        const registry = require('../../../../src/consensus/gate_registry');
        const key = 'consensus/pbft/future_view_activation.PBFT_CERTIFIED_VIEW_ACTIVATION';
        const PBFT_CERTIFIED_VIEW_ACTIVATION = registry.get(key);
        expect(PBFT_CERTIFIED_VIEW_ACTIVATION).to.deep.equal({
            mainnet: 0, 'BTC:testnet': 166100, 'LTC:testnet': 5162100, 'DOGE:testnet': 68162700, testnet: 166100, regtest: 0
        });
        expect(registry.activeAt(key, 'mainnet', null, 0, null)).to.equal(true);
        expect(registry.activeAt(key, 'testnet', null, 166099, null)).to.equal(false);
        expect(registry.activeAt(key, 'testnet', null, 166100, null)).to.equal(true);
        expect(registry.activeAt(key, 'mainnet', null, null, null)).to.equal(false);
        expect(registry.activeAt(key, 'unknown', null, BLOCK, null)).to.equal(false);
        hub.network = 'regtest';
        await consensus.handlePrePrepare(proposal());
        expect(consensus.pendingProposals.size).to.equal(0);
        expect(held()).to.have.length(1);
    });
}

function registerFutureViewProposalCases() {
    beforeEach(setup);
    afterEach(teardown);
    registerHoldingCases();
    registerCapacityCases();
    registerViewBoundaryCases();
    registerQuorumFloorCases();
    registerUnarmedCases();
    registerFiniteActivationCases();
    registerRegistryRowCases();
}

describe('Consensus certified future-view proposals', registerFutureViewProposalCases);
