'use strict';

/*********************************************************************
 *
 * Copyright © 2025-2026 Dankest, LLC
 * Based on XChain Platform by Dankest, LLC - https://dankest.llc
 *
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * This file is part of XChain Platform. Licensed under the GNU Affero
 * General Public License v3.0 or later; see LICENSE.md. A commercial
 * license (without AGPL source-disclosure terms) is available -
 * contact legal@dankest.llc.
 *
 ********************************************************************/

const assert = require('node:assert/strict');
const sinon = require('sinon');
const Consensus = require('../../../../../src/consensus/pbft.js');
const gateRegistry = require('../../../../../src/consensus/gate_registry.js');
const abandonRetry = require('../../../../../src/consensus/pbft/abandon_retry.js');
const {
    VALIDATORS_4, makeWeightSnapshot
} = require('../../../../helpers/fixtures.js');
const { waitUntil } = require('../../../../helpers/waitUntil.js');
const {
    SNAPSHOT_BLOCK, signedEnvelope, createValidatorHub, waitForRound
} = require('../../../../chaos/helpers/pbft_chaos.js');

function configVotes(hub, seq, digest) {
    for (let i = 1; i <= 2; i++) {
        hub._peerManager.emit('message', signedEnvelope('PBFT_PREPARE', {
            seq, configDigest: digest
        }, VALIDATORS_4[i]));
    }
    for (let i = 1; i <= 2; i++) {
        hub._peerManager.emit('message', signedEnvelope('PBFT_COMMIT', {
            seq, configDigest: digest
        }, VALIDATORS_4[i]));
    }
}

function configPrePrepares(hub) {
    return hub._peerManager.broadcast.getCalls()
        .filter(call => call.args[0] === 'PBFT_PRE_PREPARE')
        .map(call => call.args[1]);
}

function newConsensus(validator, network = 'regtest') {
    const hub = createValidatorHub(validator);
    hub.network = network;
    const weighted = VALIDATORS_4.map((member, index) => Object.assign({}, member, {
        source: 'source-' + index, weight: '100'
    }));
    const snapshot = makeWeightSnapshot(weighted, SNAPSHOT_BLOCK);
    hub.capabilitySnapshot = {
        getActiveValidatorSnapshot: sinon.stub().resolves(snapshot),
        getActiveWeightSnapshot: sinon.stub().resolves(snapshot),
        getQuorum: sinon.stub().returns(3)
    };
    hub.resolveBtcLatestBlock = sinon.stub().resolves(SNAPSHOT_BLOCK);
    const consensus = new Consensus(hub);
    consensus.validatorSet = VALIDATORS_4;
    hub.db.doQuery.resolves([]);
    return { hub, consensus };
}

function commitFrom(hub, seq, digest) {
    for (const phase of ['PBFT_PREPARE', 'PBFT_COMMIT']) {
        for (const i of [1, 2, 3]) {
            hub._peerManager.emit('message', signedEnvelope(phase, { seq, configDigest: digest }, VALIDATORS_4[i]));
        }
    }
}

// This hub leads X at its next sequence and gets no votes; while that round is
// open, validator 1 leads Y at seq 5 and Y commits here as a follower.
async function laterCommitWhileOpen(startSeq) {
    const { hub, consensus } = newConsensus(VALIDATORS_4[0]);
    const applied = [];
    hub.applyConfig = async (config) => { applied.push(JSON.stringify(config)); };
    consensus.seq = startSeq;
    consensus.timeout = 300;
    await consensus.start();
    const X = { BTC: { regtest: { fees: { GAS_PRICE: '8' } } } };
    const Y = { BTC: { regtest: { fees: { GAS_PRICE: '9' } } } };
    const outcome = consensus.propose(X).then(() => 'resolved', error => error);
    await waitForRound(consensus, startSeq + 1);
    hub._peerManager.emit('message', signedEnvelope('PBFT_PRE_PREPARE', {
        seq: 5, view: 0, configDigest: consensus.digest(Y), config: Y, btcBlockHeight: SNAPSHOT_BLOCK
    }, VALIDATORS_4[1]));
    await waitForRound(consensus, 5);
    commitFrom(hub, 5, consensus.digest(Y));
    await waitUntil(() => applied.length >= 1, { timeoutMs: 2000, label: 'Y applied' });
    const result = await outcome;
    await consensus.stop();
    return { hub, consensus, applied, result, X, Y };
}

describe('config PBFT abandon and retry activation', function () {
    afterEach(function () {
        sinon.restore();
    });

    it('is unarmed on public networks and active from zero on regtest', function () {
        assert.deepEqual(gateRegistry.get(abandonRetry.GATE), {
            mainnet: gateRegistry.UNARMED,
            testnet: gateRegistry.UNARMED,
            regtest: 0
        });
        assert.equal(abandonRetry.active('mainnet', 0), false);
        assert.equal(abandonRetry.active('testnet', 0), false);
        assert.equal(abandonRetry.active('regtest', 0), true);
    });

    it('keeps the legacy timeout view change below activation', function () {
        const { hub, consensus } = newConsensus(VALIDATORS_4[0], 'mainnet');
        consensus.initiateViewChange(4, 3, false, [], null);
        assert.equal(consensus.view, 1);
        assert.equal(hub._peerManager.broadcast.calledWith('PBFT_VIEW_CHANGE'), true);
    });

    it('abandons a follower round without changing view or sending VIEW_CHANGE', followerRoundAbandoned);

    it('drops proof-less view messages after activation', proofLessViewMessagesDropped);

    it('retries the same config later and never proposes two configs at one sequence', retriesSameConfigLater);

    it('does not re-propose a timed-out config over a later config committed while it was open', async function () {
        const { hub, consensus, applied, result, Y } = await laterCommitWhileOpen(3);
        assert.ok(result instanceof Error, 'the proposal must reject');
        assert.match(result.message, /did not re-propose/);
        assert.deepEqual(applied, [JSON.stringify(Y)]);
        assert.deepEqual(configPrePrepares(hub).map(p => p.seq), [4]);
        assert.equal(consensus.view, 0);
    });

    it('does not re-propose when the later config commits below the open sequence', async function () {
        const { hub, applied, result, Y } = await laterCommitWhileOpen(7);
        assert.ok(result instanceof Error, 'the proposal must reject');
        assert.match(result.message, /did not re-propose/);
        assert.deepEqual(applied, [JSON.stringify(Y)]);
        assert.deepEqual(configPrePrepares(hub).map(p => p.seq), [8]);
    });

    it('a follower that times out alone cannot be moved to a second leader for that sequence',
        followerTimedOutAloneKeepsLeader);
});

async function followerRoundAbandoned() {
    const { hub, consensus } = newConsensus(VALIDATORS_4[1]);
    consensus.timeout = 20;
    await consensus.start();
    const config = { BTC: { regtest: { fees: { GAS_PRICE: '7' } } } };
    const digest = consensus.digest(config);
    hub._peerManager.emit('message', signedEnvelope('PBFT_PRE_PREPARE', {
        seq: 4, view: 0, configDigest: digest, config,
        btcBlockHeight: SNAPSHOT_BLOCK
    }, VALIDATORS_4[0]));
    await waitForRound(consensus, 4);
    await waitUntil(() => !consensus.pendingProposals.has(4), {
        timeoutMs: 1000, label: 'active follower round abandonment'
    });
    assert.equal(consensus.view, 0);
    assert.equal(hub._peerManager.broadcast.calledWith('PBFT_VIEW_CHANGE'), false);
    await consensus.stop();
}

function proofLessViewMessagesDropped() {
    const { hub, consensus } = newConsensus(VALIDATORS_4[2]);
    for (const validator of [VALIDATORS_4[0], VALIDATORS_4[1], VALIDATORS_4[3]]) {
        consensus.handleMessage(signedEnvelope('PBFT_VIEW_CHANGE', {
            view: 1, seq: 1
        }, validator));
    }
    consensus.handleMessage(signedEnvelope('PBFT_NEW_VIEW', {
        view: 1, seq: 1
    }, VALIDATORS_4[2]));
    assert.equal(consensus.view, 0);
    assert.equal(hub._peerManager.broadcast.called, false);
    assert.equal(consensus.pendingViewChanges.size, 0);
}

async function retriesSameConfigLater() {
    const { hub, consensus } = newConsensus(VALIDATORS_4[0]);
    consensus.seq = 3;
    consensus.timeout = 2000;
    await consensus.start();

    const first = { BTC: { regtest: { fees: { GAS_PRICE: '8' } } } };
    const second = { BTC: { regtest: { fees: { GAS_PRICE: '9' } } } };
    const firstPromise = consensus.propose(first);
    await waitForRound(consensus, 4);
    await waitForRound(consensus, 8);
    configVotes(hub, 8, consensus.digest(first));
    await firstPromise;

    const secondPromise = consensus.propose(second);
    await waitForRound(consensus, 12);
    configVotes(hub, 12, consensus.digest(second));
    await secondPromise;

    const proposals = configPrePrepares(hub);
    const digestsBySeq = new Map();
    for (const proposal of proposals) {
        if (!digestsBySeq.has(proposal.seq)) digestsBySeq.set(proposal.seq, new Set());
        digestsBySeq.get(proposal.seq).add(proposal.configDigest);
    }
    assert.deepEqual(proposals.map(p => p.seq), [4, 8, 12]);
    assert.deepEqual(proposals.slice(0, 2).map(p => p.configDigest),
        [consensus.digest(first), consensus.digest(first)]);
    assert.equal([...digestsBySeq.values()].every(digests => digests.size === 1), true);
    assert.equal(hub._peerManager.broadcast.calledWith('PBFT_VIEW_CHANGE'), false);
    assert.equal(consensus.view, 0);
    await consensus.stop();
}

// After the follower drops its round alone, a view-change quorum, a NEW_VIEW
// and a view-1 PRE_PREPARE from the view-1 leader must not open a second round.
async function followerTimedOutAloneKeepsLeader() {
    const { hub, consensus } = newConsensus(VALIDATORS_4[1]);
    consensus.timeout = 20;
    await consensus.start();
    const config = { BTC: { regtest: { fees: { GAS_PRICE: '7' } } } };
    hub._peerManager.emit('message', signedEnvelope('PBFT_PRE_PREPARE', {
        seq: 4, view: 0, configDigest: consensus.digest(config), config, btcBlockHeight: SNAPSHOT_BLOCK
    }, VALIDATORS_4[0]));
    await waitForRound(consensus, 4);
    await waitUntil(() => !consensus.pendingProposals.has(4), { timeoutMs: 1000, label: 'abandonment' });

    const members = consensus.memberPubkeySet(makeWeightSnapshot(VALIDATORS_4, SNAPSHOT_BLOCK));
    const next = consensus.leaderAt(4, 1, members);
    const nextLeader = VALIDATORS_4.find(v => v.pubkey === next.pubkey || v.addr === next.addr);
    assert.ok(nextLeader && nextLeader !== VALIDATORS_4[0], 'view 1 elects a different leader');
    for (const v of VALIDATORS_4.filter(m => m !== VALIDATORS_4[1])) {
        hub._peerManager.emit('message', signedEnvelope('PBFT_VIEW_CHANGE', { view: 1, seq: 4 }, v));
    }
    hub._peerManager.emit('message', signedEnvelope('PBFT_NEW_VIEW', { view: 1, seq: 4 }, nextLeader));
    const other = { BTC: { regtest: { fees: { GAS_PRICE: '6' } } } };
    hub._peerManager.emit('message', signedEnvelope('PBFT_PRE_PREPARE', {
        seq: 4, view: 1, configDigest: consensus.digest(other), config: other, btcBlockHeight: SNAPSHOT_BLOCK
    }, nextLeader));
    await waitUntil(() => consensus.futurePrePrepares.size > 0 || consensus.pendingProposals.has(4), {
        timeoutMs: 1000, label: 'the view-1 PRE_PREPARE to be handled'
    });
    assert.equal(consensus.futurePrePrepares.size, 1);
    assert.equal(consensus.view, 0);
    assert.equal(consensus.pendingProposals.has(4), false);
    const prepares = hub._peerManager.broadcast.getCalls()
        .filter(call => call.args[0] === 'PBFT_PREPARE' && call.args[1].configDigest === consensus.digest(other));
    assert.equal(prepares.length, 0);
    await consensus.stop();
}
