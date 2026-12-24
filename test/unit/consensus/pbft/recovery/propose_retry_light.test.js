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
const crypto = require('node:crypto');
const proposePart = require('../../../../../src/consensus/pbft/propose.js');
const viewChangePart = require('../../../../../src/consensus/pbft/view_change.js');
const gateRegistry = require('../../../../../src/consensus/gate_registry.js');
const abandonRetry = require('../../../../../src/consensus/pbft/abandon_retry.js');

const MEMBERS = Array.from({ length: 4 }, (_, index) => ({
    addr: 'validator-' + index,
    pubkey: String(index).padStart(2, '0').repeat(32)
}));

function activeHarness(network) {
    const sent = [];
    const snapshot = { blockIndex: 100, validators: MEMBERS };
    const self = {
        hub: {
            network,
            capabilitySnapshot: { getQuorum: () => 3 }
        },
        peerManager: {
            validatorAddr: MEMBERS[0].addr,
            broadcast: (type, data) => sent.push({ type, data }),
            getPeerStatus: () => []
        },
        validatorSet: MEMBERS,
        pendingProposals: new Map(),
        seq: 3,
        lastAppliedSeq: 0,
        view: 0,
        timeout: 15,
        minValidators: 1,
        propose: proposePart.propose,
        lockSnapshot: async () => ({ snapshot, weighted: false, requestedBlockIndex: 100 }),
        isFederated: () => false,
        hasDeterministicSnapshot: () => true,
        isEmptyFederationSnapshot: () => false,
        memberPubkeySet: () => new Set(MEMBERS.map(member => member.pubkey)),
        leaderAt: seq => MEMBERS[seq % MEMBERS.length],
        getLeader: seq => MEMBERS[seq % MEMBERS.length],
        isLeaderIdentity: leader => leader.addr === MEMBERS[0].addr,
        selfPubkey: () => MEMBERS[0].pubkey,
        normalizeValidators: () => [],
        addSelfPubkey: set => set.add(MEMBERS[0].pubkey),
        digest: config => crypto.createHash('sha256').update(JSON.stringify(config)).digest('hex'),
        equivVote: () => ({}),
        checkPrepareQuorum: () => {},
        applyConfig: async () => true,
        initiateViewChange: () => { self.viewChanges += 1; },
        viewChanges: 0
    };
    return { self, sent };
}

async function waitForRound(self, seq) {
    const deadline = Date.now() + 1000;
    while (!self.pendingProposals.has(seq)) {
        if (Date.now() >= deadline) throw new Error('round ' + seq + ' did not open');
        await new Promise(resolve => setTimeout(resolve, 1));
    }
    return self.pendingProposals.get(seq);
}

function completeRound(self, seq) {
    const proposal = self.pendingProposals.get(seq);
    assert.ok(proposal, 'round is open');
    proposal.resolved = true;
    clearTimeout(proposal.timer);
    self.pendingProposals.delete(seq);
    proposal.resolve(true);
}

describe('config proposal retry without full consensus dependencies', function () {
    it('registers one gate unarmed publicly and active on regtest', function () {
        assert.deepEqual(gateRegistry.get(abandonRetry.GATE), {
            mainnet: gateRegistry.UNARMED,
            testnet: gateRegistry.UNARMED,
            regtest: 0
        });
        assert.equal(abandonRetry.active('mainnet', 0), false);
        assert.equal(abandonRetry.active('regtest', 0), true);
    });

    it('retries unchanged bytes at later unique sequences after timeout', retriesUnchangedBytes);

    it('preserves one-shot legacy timeout behavior below activation', async function () {
        const { self, sent } = activeHarness('mainnet');
        await assert.rejects(proposePart.propose.call(self,
            { BTC: { mainnet: { fees: { GAS_PRICE: '8' } } } }), /Consensus timeout for seq 4/);
        assert.deepEqual(sent.filter(message => message.type === 'PBFT_PRE_PREPARE')
            .map(message => message.data.seq), [4]);
        assert.equal(self.viewChanges, 1);
    });

    it('drops proof-less view messages without moving active nodes', function () {
        const self = {
            hub: { network: 'regtest' },
            view: 0,
            pendingViewChanges: new Map(),
            pendingViewChangePubkeys: new Map()
        };
        viewChangePart.handleViewChange.call(self, {
            type: 'PBFT_VIEW_CHANGE', sender: MEMBERS[1].addr, data: { view: 1, seq: 4 }
        });
        viewChangePart.handleNewView.call(self, {
            type: 'PBFT_NEW_VIEW', sender: MEMBERS[1].addr, data: { view: 1, seq: 4 }
        });
        assert.equal(self.view, 0);
        assert.equal(self.pendingViewChanges.size, 0);
        assert.equal(self.pendingViewChangePubkeys.size, 0);
    });
});

async function retriesUnchangedBytes() {
    const { self, sent } = activeHarness('regtest');
    const first = { BTC: { regtest: { fees: { GAS_PRICE: '8' } } } };
    const second = { BTC: { regtest: { fees: { GAS_PRICE: '9' } } } };

    const firstPromise = proposePart.propose.call(self, first);
    await waitForRound(self, 4);
    await waitForRound(self, 8);
    completeRound(self, 8);
    await firstPromise;

    const secondPromise = proposePart.propose.call(self, second);
    await waitForRound(self, 12);
    completeRound(self, 12);
    await secondPromise;

    const proposals = sent.filter(message => message.type === 'PBFT_PRE_PREPARE')
        .map(message => message.data);
    assert.deepEqual(proposals.map(proposal => proposal.seq), [4, 8, 12]);
    assert.equal(proposals[0].configDigest, proposals[1].configDigest);
    assert.notEqual(proposals[1].configDigest, proposals[2].configDigest);
    assert.equal(new Set(proposals.map(proposal => proposal.seq)).size, proposals.length);
    assert.equal(self.viewChanges, 0);
}

describe('config proposal retry bounds', function () {
    it('stops after one re-proposal when the retried round also times out', async function () {
        const { self, sent } = activeHarness('regtest');
        await assert.rejects(proposePart.propose.call(self,
            { BTC: { regtest: { fees: { GAS_PRICE: '8' } } } }), /abandoned timed-out config seq 8 \(/);
        assert.deepEqual(sent.filter(message => message.type === 'PBFT_PRE_PREPARE')
            .map(message => message.data.seq), [4, 8]);
        assert.equal(self.viewChanges, 0);
    });

    it('stops walking to a retry slot once a later config commits after the timeout', async function () {
        const { self, sent } = activeHarness('regtest');
        let locks = 0;
        const lock = self.lockSnapshot;
        self.lockSnapshot = async () => {
            if (++locks === 3) self.lastAppliedSeq = 6;
            return lock();
        };
        await assert.rejects(proposePart.propose.call(self,
            { BTC: { regtest: { fees: { GAS_PRICE: '8' } } } }), /seq 4 and did not re-propose/);
        assert.deepEqual(sent.filter(message => message.type === 'PBFT_PRE_PREPARE')
            .map(message => message.data.seq), [4]);
        assert.equal(self.seq, 5);
    });
});
