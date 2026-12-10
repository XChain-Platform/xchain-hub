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

let consensus, peers, clock;

function setup() {
    clock = sinon.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const hub = createMockHub({ network: 'mainnet' });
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

function proposal(seq, config = { x: 1 }) {
    const signer = VALIDATORS_4[seq % 4];
    return { sender: signer.addr, sig_pubkey: signer.pubkey,
        data: { seq, view: 0, config, configDigest: consensus.digest(config), btcBlockHeight: BLOCK } };
}

function vote(seq, index) {
    const signer = VALIDATORS_4[index];
    consensus.handleViewChange({ sender: signer.addr, sig_pubkey: signer.pubkey, data: { seq, view: 1 } });
}

function honestVotes() {
    vote(5, 0);
    vote(5, 1);
    expect(consensus.view).to.equal(0);
    expect(consensus.pendingViewChanges.get(1).size).to.equal(2);
}

async function expectPrepared(config = { x: 1 }) {
    peers.broadcast.resetHistory();
    await consensus.handlePrePrepare(proposal(6, config));
    expect(peers.broadcast.calledWith('PBFT_PREPARE', sinon.match({ seq: 6 })),
        'honest (6,0) broadcasts PREPARE').to.equal(true);
    expect(consensus.pendingProposals.get(6).view).to.equal(0);
    expect(consensus.pendingProposals.get(6).digest).to.equal(consensus.digest(config));
}

function registerMixedSequenceCases() {

    for (const different of [false, true]) {
        it('prepares fresh (6,0) after mixed-sequence quorum and expiry with ' +
            (different ? 'different' : 'same') + ' config', async function () {
            await consensus.handlePrePrepare(proposal(5));
            await consensus.handlePrePrepare(proposal(6));
            expect(consensus.pendingProposals.size).to.equal(2);
            honestVotes();
            vote(6, 3);
            expect(consensus.view).to.equal(1);
            await clock.tickAsync(consensus.timeout * 2 + 1);
            expect(consensus.pendingProposals.has(6)).to.equal(false);
            await expectPrepared(different ? { x: 2 } : { x: 1 });
        });
    }

    it('prepares fresh (6,0) after leftover votes for applied seq 5 complete the pool', async function () {
        await consensus.handlePrePrepare(proposal(5));
        honestVotes();
        sinon.stub(consensus, 'applyConfig').resolves();
        sinon.stub(consensus, 'saveSeq').resolves();
        const configDigest = consensus.digest({ x: 1 });
        for (const signer of VALIDATORS_4.slice(0, 3)) {
            consensus.handleCommit({ sender: signer.addr, sig_pubkey: signer.pubkey,
                data: { seq: 5, configDigest } });
        }
        await clock.tickAsync(0);
        expect(consensus.lastAppliedSeq).to.equal(5);
        expect(consensus.pendingProposals.has(5)).to.equal(false);
        expect(consensus.pendingViewChanges.get(1).size).to.equal(2);
        await consensus.handlePrePrepare(proposal(6));
        vote(6, 3);
        expect(consensus.view).to.equal(1);
        await clock.tickAsync(consensus.timeout * 2 + 1);
        expect(consensus.pendingProposals.has(6)).to.equal(false);
        await expectPrepared();
    });
}

function registerExactViewCases() {
    it('prepares repeated (6,0) after the deciding vote names seq 6', async function () {
        await consensus.handlePrePrepare(proposal(5));
        await consensus.handlePrePrepare(proposal(6));
        honestVotes();
        vote(6, 3);
        expect(consensus.view).to.equal(1);
        expect(consensus.pendingProposals.has(6)).to.equal(true);
        await expectPrepared();
    });

    it('releases the exact view without setting a floor for a mixed-sequence pool', async function () {
        await consensus.handlePrePrepare(proposal(5));
        await consensus.handlePrePrepare(proposal(6));
        honestVotes();
        vote(6, 3);
        expect(consensus.isViewCertified(6, 1)).to.equal(true);
        expect(consensus.isViewCertified(6, 0)).to.equal(true);
        expect(consensus.pendingViewChanges.has(1)).to.equal(false);
        expect(consensus.pendingViewChangePubkeys.has(1)).to.equal(false);
    });
}

function registerPoolResetCases() {
    it('does not reuse sequence votes after stop clears the pools', async function () {
        await consensus.handlePrePrepare(proposal(6));
        vote(6, 0);
        vote(6, 1);
        await consensus.stop();
        await consensus.handlePrePrepare(proposal(5));
        await consensus.handlePrePrepare(proposal(6));
        honestVotes();
        vote(6, 3);
        await expectPrepared();
    });

    it('does not reuse sequence votes after accepting and recreating a view bucket', async function () {
        await consensus.handlePrePrepare(proposal(5));
        await consensus.handlePrePrepare(proposal(6));
        honestVotes();
        vote(6, 3);
        vote(5, 0);
        vote(5, 1);
        vote(6, 3);
        await expectPrepared();
    });

    it('deduplicates aliases when one signer changes the sequence it names', async function () {
        await consensus.handlePrePrepare(proposal(5));
        await consensus.handlePrePrepare(proposal(6));
        for (let index = 0; index < 3; index++) {
            consensus.handleViewChange({ sender: 'alias-' + index,
                sig_pubkey: VALIDATORS_4[3].pubkey.toUpperCase(), data: { seq: 6, view: 1 } });
        }
        vote(5, 3);
        vote(5, 0);
        vote(6, 1);
        expect(consensus.view).to.equal(1);
        await expectPrepared();
    });
}

function registerViewChangeSequenceCases() {
    beforeEach(setup);
    afterEach(teardown);
    registerMixedSequenceCases();
    registerExactViewCases();
    registerPoolResetCases();
}

describe('Consensus view-change sequence quorum', registerViewChangeSequenceCases);
