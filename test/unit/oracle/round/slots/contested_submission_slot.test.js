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

// A submission's sender address is only claimed, and nothing ties it to a key when
// the registry has no row for it. A member that claims a chain-only validator's
// address first must not cost that validator its place in the round.
const sinon = require('sinon');
const { expect } = require('chai');
const OracleRound = require('../../../../../src/oracle/round');
const OracleConsensus = require('../../../../../src/oracle/consensus');
const gateRegistry = require('../../../../../src/consensus/gate_registry');
const { SLOT_GATE, submitterAddresses, fallbackBesideLeader } = require('../../../../../src/oracle/round/submission_slot');
const { createMockHub } = require('../../../../helpers/mockHub');
const { VALIDATORS_4, makeCapabilitySnapshotStub } = require('../../../../helpers/fixtures');

// Round 5 over four members elects the second one, so the faulty member leads.
const ROUND = 5;
const [VICTIM, FAULTY, OBSERVER, OTHER] = VALIDATORS_4;
const DERIVED = VICTIM.addr + '#' + VICTIM.pubkey;
let hub, oracle;

function price(value) {
    return [{ coinPair: 'BTC/USD', price: value, sources: 2 }];
}

function submit(sender, pubkey, value) {
    oracle.handleMessage({
        type: 'ORACLE_PRICE_SUBMIT', sender, sig_pubkey: pubkey, timestamp: Date.now(),
        data: { round: ROUND, prices: price(value), sources: 2 }
    });
}

function setUp(network) {
    hub = createMockHub({ network, validatorAddr: OBSERVER.addr });
    hub._peerManager.validatorPubkeys = new Map(
        [FAULTY, OBSERVER, OTHER].map(v => [v.addr, v.pubkey]));
    hub._peerManager.effectiveSignerSet = new Set(VALIDATORS_4.map(v => v.pubkey));
    oracle = new OracleRound(hub);
    oracle.currentRound = ROUND;
    oracle.roundStartTime = Date.now();
    sinon.stub(oracle, 'persistSubmissions').resolves();
    sinon.stub(oracle, 'persistFromStakeWeight').resolves();
}

function stealSlot() {
    submit(VICTIM.addr, FAULTY.pubkey, '104000');
    submit(VICTIM.addr, VICTIM.pubkey, '100000');
    submit(FAULTY.addr, FAULTY.pubkey, '104000');
}

function consensusFor() {
    const consensus = new OracleConsensus(hub, { getSubmissions: () => oracle.submissions.get(ROUND) });
    hub.resolveBtcLatestBlock = sinon.stub().resolves(900000);
    hub.capabilitySnapshot = makeCapabilitySnapshotStub(VALIDATORS_4);
    consensus.setValidatorSet([FAULTY, OBSERVER, OTHER]);
    consensus.minSubmissions = 1;
    return consensus;
}

function proposeFrom(consensus, proposer, value) {
    const prices = [{ coinPair: 'BTC/USD', price: value }];
    return consensus.handlePropose({
        type: 'ORACLE_PROPOSE', sender: proposer.addr, sig_pubkey: proposer.pubkey,
        data: { round: ROUND, prices, digest: consensus.digest(ROUND, prices), btcBlockHeight: 900000 }
    });
}

function registerIngestCases() {
    it('keeps the real submission beside the forged one at the activation', function () {
        setUp('regtest');
        stealSlot();
        const subs = oracle.submissions.get(ROUND);
        expect([...subs.keys()]).to.deep.equal([VICTIM.addr, DERIVED]);
        expect(subs.get(VICTIM.addr).pubkey).to.equal(FAULTY.pubkey);
        expect(subs.get(DERIVED)).to.include({ pubkey: VICTIM.pubkey, claimedSender: VICTIM.addr });
        expect(subs.get(DERIVED).prices[0].price).to.equal('100000');
        const audited = oracle.persistFromStakeWeight.getCalls().map(call => call.args[3]);
        expect(audited).to.deep.equal([FAULTY.pubkey, VICTIM.pubkey]);
    });

    for (const network of ['mainnet', 'testnet']) {
        it('keeps first-submission-per-address below the activation on ' + network, function () {
            setUp(network);
            stealSlot();
            const subs = oracle.submissions.get(ROUND);
            expect([...subs.keys()]).to.deep.equal([VICTIM.addr]);
            expect(subs.get(VICTIM.addr).pubkey).to.equal(FAULTY.pubkey);
            expect(subs.get(VICTIM.addr)).to.not.have.property('claimedSender');
        });
    }

    it('files an uncontested round the same way on both sides', function () {
        const filed = ['mainnet', 'regtest'].map(network => {
            setUp(network);
            for (const v of [OTHER, VICTIM, FAULTY]) submit(v.addr, v.pubkey, '100000');
            submit(VICTIM.addr, VICTIM.pubkey, '100001');
            return [...oracle.submissions.get(ROUND)]
                .map(([slot, sub]) => [slot, sub.pubkey, sub.prices[0].price, Object.keys(sub)]);
        });
        expect(filed[1]).to.deep.equal(filed[0]);
        expect(filed[0].map(row => row[0])).to.deep.equal([OTHER.addr, VICTIM.addr, FAULTY.addr]);
    });

    it('still files the victim when two keys squat both spellings of its slot', function () {
        setUp('regtest');
        submit(VICTIM.addr, FAULTY.pubkey, '104000');
        submit(DERIVED, OTHER.pubkey, '104000');
        submit(VICTIM.addr, VICTIM.pubkey, '100000');
        const held = [...oracle.submissions.get(ROUND).values()].map(sub => sub.pubkey);
        expect(held).to.deep.equal([FAULTY.pubkey, OTHER.pubkey, VICTIM.pubkey]);
    });
}

function registerConsumerCases() {
    it('elects the fallback by claimed address, not by the derived slot', async function () {
        setUp('regtest');
        stealSlot();
        submit(OTHER.addr, OTHER.pubkey, '100000');
        const consensus = consensusFor();
        consensus.roundReadyAt.set(ROUND, Date.now() - consensus.leaderTimeout - 1);
        await proposeFrom(consensus, VICTIM, '100000.00000000');
        expect(consensus.pendingRounds.has(ROUND)).to.equal(true);
        clearTimeout(consensus.pendingRounds.get(ROUND).timer);
    });

    it('never uses the proposer own contested submission as its co-sign reference', async function () {
        setUp('regtest');
        submit(VICTIM.addr, FAULTY.pubkey, '100000');
        submit(VICTIM.addr, VICTIM.pubkey, '900000');
        const consensus = consensusFor();
        consensus.roundReadyAt.set(ROUND, Date.now() - consensus.leaderTimeout - 1);
        const rejects = [];
        consensus.on('oracle:propose-rejected', reject => rejects.push(reject.reason));
        await proposeFrom(consensus, VICTIM, '900000.00000000');
        expect(rejects).to.deep.equal(['unverifiable-new-pair']);
        expect(consensus.pendingRounds.has(ROUND)).to.equal(false);
    });

    it('lists claimed addresses in the proposal hint', function () {
        setUp('regtest');
        stealSlot();
        submit(OTHER.addr, OTHER.pubkey, '100000');
        const subs = oracle.submissions.get(ROUND);
        expect(submitterAddresses(subs)).to.deep.equal([VICTIM.addr, VICTIM.addr, OTHER.addr]);
    });
}

function registerElectionCases() {
    for (const [name, leader] of [['known', VICTIM], ['unknown', { addr: null, pubkey: VICTIM.pubkey }]]) {
        it('never elects a contested leader address as the fallback, leader address ' + name, function () {
            setUp('regtest');
            stealSlot();
            submit(OTHER.addr, OTHER.pubkey, '100000');
            const subs = oracle.submissions.get(ROUND);
            const leaderSlot = consensusFor().leaderSubmissionAddr(subs, leader);
            expect(fallbackBesideLeader(subs, leaderSlot, leader)).to.equal(OTHER.addr);
        });
    }

    it('keeps the victim electable when the leader is the one squatting its address', function () {
        setUp('regtest');
        stealSlot();
        submit(OTHER.addr, OTHER.pubkey, '100000');
        const subs = oracle.submissions.get(ROUND);
        const leaderSlot = consensusFor().leaderSubmissionAddr(subs, FAULTY);
        expect(leaderSlot).to.equal(VICTIM.addr);
        expect(fallbackBesideLeader(subs, leaderSlot, FAULTY)).to.equal(VICTIM.addr);
    });
}

describe('Oracle round contested submission slot', function () {
    afterEach(function () { sinon.restore(); });

    it('is unarmed on public networks and armed from genesis on regtest', function () {
        const now = Math.floor(Date.now() / 1000);
        expect(gateRegistry.get(SLOT_GATE)).to.deep.equal({
            mainnet: gateRegistry.UNARMED, testnet: gateRegistry.UNARMED, regtest: 0
        });
        expect(gateRegistry.activeAt(SLOT_GATE, 'mainnet', null, null, now)).to.equal(false);
        expect(gateRegistry.activeAt(SLOT_GATE, 'testnet', null, null, now)).to.equal(false);
        expect(gateRegistry.activeAt(SLOT_GATE, 'regtest', null, null, now)).to.equal(true);
    });

    registerIngestCases();
    registerConsumerCases();
    registerElectionCases();
});
