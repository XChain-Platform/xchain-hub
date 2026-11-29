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

const sinon = require('sinon');
const { expect } = require('chai');
const Consensus = require('../../../../src/consensus/pbft');
const { createMockHub } = require('../../../helpers/mockHub');
const { VALIDATORS_4, VALIDATORS_7, makeFederationSnapshot } = require('../../../helpers/fixtures');

const SEQ = 28;
const CONFIG = { BTC: { mainnet: { node: { GAS_PRICE: '700700' } } } };

function deferred() {
    let resolve;
    const promise = new Promise((done) => { resolve = done; });
    return { promise, resolve };
}

function envelope(consensus, block) {
    return {
        type: 'PBFT_PRE_PREPARE',
        sender: VALIDATORS_7[0].addr,
        sig_pubkey: VALIDATORS_7[0].pubkey,
        data: {
            seq: SEQ,
            view: 0,
            config: CONFIG,
            configDigest: consensus.digest(CONFIG),
            btcBlockHeight: block
        }
    };
}

function registerLockOrderingTests(getState) {
    it('keeps the first locked round when a second lock completes later', async function () {
        const { hub, consensus, locks } = getState();
        const firstCall = consensus.handlePrePrepare(envelope(consensus, 100));
        const secondCall = consensus.handlePrePrepare(envelope(consensus, 101));
        await new Promise((done) => setImmediate(done));

        locks.get(100).resolve({ snapshot: makeFederationSnapshot(VALIDATORS_4, 100), weighted: false });
        await firstCall;
        const firstProposal = consensus.pendingProposals.get(SEQ);
        firstProposal.preparePubkeys.add('held-vote');

        locks.get(101).resolve({ snapshot: makeFederationSnapshot(VALIDATORS_7, 101), weighted: false });
        await secondCall;

        expect(consensus.pendingProposals.get(SEQ)).to.equal(firstProposal);
        expect(firstProposal.btcBlockHeight).to.equal(100);
        expect(firstProposal.quorum).to.equal(3);
        expect(firstProposal.preparePubkeys.has('held-vote')).to.equal(true);
        const prepareCalls = hub._peerManager.broadcast.getCalls()
            .filter((call) => call.args[0] === 'PBFT_PREPARE');
        expect(prepareCalls).to.have.length(2);
        expect(consensus.equivVote.getCalls().map((call) => call.args[3])).to.deep.equal([100, 100]);
    });

    it('keeps the first completed lock when completion order reverses', async function () {
        const { hub, consensus, locks } = getState();
        const firstCall = consensus.handlePrePrepare(envelope(consensus, 100));
        const secondCall = consensus.handlePrePrepare(envelope(consensus, 101));
        await new Promise((done) => setImmediate(done));

        locks.get(101).resolve({ snapshot: makeFederationSnapshot(VALIDATORS_7, 101), weighted: false });
        await secondCall;
        const firstProposal = consensus.pendingProposals.get(SEQ);

        locks.get(100).resolve({ snapshot: makeFederationSnapshot(VALIDATORS_4, 100), weighted: false });
        await firstCall;

        expect(consensus.pendingProposals.get(SEQ)).to.equal(firstProposal);
        expect(firstProposal.btcBlockHeight).to.equal(101);
        expect(firstProposal.quorum).to.equal(5);
        const prepareCalls = hub._peerManager.broadcast.getCalls()
            .filter((call) => call.args[0] === 'PBFT_PREPARE');
        expect(prepareCalls).to.have.length(2);
        expect(consensus.equivVote.getCalls().map((call) => call.args[3])).to.deep.equal([101, 101]);
    });
}

function registerLifecycleTests(getState) {
    it('does not reopen a sequence applied while the second lock is in flight', async function () {
        const { hub, consensus, locks } = getState();
        const firstCall = consensus.handlePrePrepare(envelope(consensus, 100));
        const secondCall = consensus.handlePrePrepare(envelope(consensus, 101));
        await new Promise((done) => setImmediate(done));
        locks.get(100).resolve({ snapshot: makeFederationSnapshot(VALIDATORS_4, 100), weighted: false });
        await firstCall;

        consensus.lastAppliedSeq = SEQ;
        consensus.pendingProposals.delete(SEQ);
        const prepareCount = hub._peerManager.broadcast.callCount;
        locks.get(101).resolve({ snapshot: makeFederationSnapshot(VALIDATORS_7, 101), weighted: false });
        await secondCall;

        expect(consensus.pendingProposals.has(SEQ)).to.equal(false);
        expect(hub._peerManager.broadcast.callCount).to.equal(prepareCount);
    });

    it('does not let an expired round timer delete a replacement object', async function () {
        const { consensus, locks } = getState();
        const clock = sinon.useFakeTimers();
        locks.get(100).resolve({ snapshot: makeFederationSnapshot(VALIDATORS_4, 100), weighted: false });
        await consensus.handlePrePrepare(envelope(consensus, 100));
        const replacement = { resolved: false, timer: null };
        consensus.pendingProposals.set(SEQ, replacement);

        clock.tick(consensus.timeout * 2 + 1);

        expect(consensus.pendingProposals.get(SEQ)).to.equal(replacement);
    });
}

describe('Consensus: concurrent PRE_PREPARE snapshot locking', function () {
    let hub, consensus, locks;

    beforeEach(function () {
        const identity = {
            getPubkeyHex: sinon.stub().returns(VALIDATORS_7[1].pubkey),
            sign: sinon.stub().returns('bb'.repeat(64)),
            signEnvelope: sinon.stub().returns('cc'.repeat(64))
        };
        const validatorPubkeys = new Map(VALIDATORS_7.map((v) => [v.addr, v.pubkey]));
        hub = createMockHub({
            network: 'mainnet', validatorAddr: VALIDATORS_7[1].addr,
            identity, validatorPubkeys
        });
        hub.resolveBtcLatestBlock = sinon.stub().resolves(101);
        hub.capabilitySnapshot = {
            getQuorum: sinon.stub().callsFake((snapshot) => snapshot.validators.length === 4 ? 3 : 5)
        };
        consensus = new Consensus(hub);
        consensus.setValidatorSet(VALIDATORS_7);
        locks = new Map([[100, deferred()], [101, deferred()]]);
        sinon.stub(consensus, 'lockSnapshot').callsFake((block) => locks.get(block).promise);
        sinon.spy(consensus, 'equivVote');
    });

    afterEach(function () {
        for (const proposal of consensus.pendingProposals.values()) {
            if (proposal && proposal.timer) clearTimeout(proposal.timer);
        }
        sinon.restore();
    });

    const getState = () => ({ hub, consensus, locks });
    registerLockOrderingTests(getState);
    registerLifecycleTests(getState);
});
