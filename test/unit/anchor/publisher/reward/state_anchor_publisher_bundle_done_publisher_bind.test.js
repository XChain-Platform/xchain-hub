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

// GENERATED

const { expect } = require('chai');
const ar = require('../../../../../src/consensus/gates/anchor_reward_gate.js');
const registry = require('../../../../../src/consensus/gate_registry.js');
const StateAnchorPublisher = require('../../../../../src/anchor/publisher.js');

const GATE = 'anchor/publisher/bundle_done.BUNDLE_DONE_PUBLISHER_BIND_ACTIVATION';
const PUBLISHER = 'ab'.repeat(32);
const TXID = 'cd'.repeat(32);
const ROWS = [{ chain: 'BTC', block_index: 10, checkpoint_seq: 1, snapshot_block: 50 }];

function makePublisher(verdict){
    const pub = Object.create(StateAnchorPublisher.prototype);
    pub.stamps = [];
    pub.rewards = [];
    pub.bindings = [];
    pub.db = {
        updateStateCheckpoint: async (...args) => pub.stamps.push(args)
    };
    pub.recordReward = (...args) => pub.rewards.push(args);
    pub.drainBindingVerdict = async (entry) => {
        pub.bindings.push(entry);
        return verdict;
    };
    return pub;
}

async function apply(pub, network){
    await pub.applyBundleDone({ network, txid: TXID, snapshot_block: 50, sections: [] }, PUBLISHER, ROWS);
}

function registerGateRowCase(){
    it('is armed from mainnet and regtest genesis and on testnet at its v0.25.0 heights', function () {
        // The v0.25.0 cut arms BTC:testnet 157073, LTC:testnet 4928460, DOGE:testnet 68009330,
        // and the bare testnet key at the BTC height for the null-coin read.
        expect(registry.get(GATE)).to.deep.equal({
            mainnet: 0,
            'BTC:testnet': 157073,
            'LTC:testnet': 4928460,
            'DOGE:testnet': 68009330,
            testnet: 157073,
            regtest: 0
        });
    });
}

function registerBindingVerdictCases(){
    for(const verdict of ['rejected', 'unknown']){
        it('does not mirror the reward on regtest when the publisher binding is ' + verdict, async function () {
            const pub = makePublisher(verdict);

            await apply(pub, 'regtest');

            expect(pub.stamps).to.have.length(1);
            expect(pub.rewards).to.deep.equal([]);
            expect(pub.bindings).to.have.length(1);
        });
    }

    it('mirrors the reward on regtest only when the txid binds to the publisher', async function () {
        const pub = makePublisher('verified');

        await apply(pub, 'regtest');

        expect(pub.rewards).to.deep.equal([
            ['anchor_bundle', 50, PUBLISHER, 50, 'regtest']
        ]);
        expect(pub.bindings).to.deep.equal([{
            rewardType: 'anchor_bundle',
            network: 'regtest',
            publisher: PUBLISHER,
            roundReference: 50,
            snapshotBlock: 50,
            txid: TXID
        }]);
    });
}

function registerLegacyMirrorCases(){
    it('enforces publisher binding on mainnet from genesis', async function () {
        const pub = makePublisher('rejected');

        await apply(pub, 'mainnet');

        expect(pub.rewards).to.deep.equal([]);
        expect(pub.bindings).to.have.length(1);
    });

    it('preserves the legacy mirror before activation on testnet', async function () {
        const pub = makePublisher('rejected');

        await apply(pub, 'testnet');

        expect(pub.rewards).to.have.length(1);
        expect(pub.bindings).to.deep.equal([]);
    });
}

function registerRetiredMirrorCase(){
    it('does not query the binding after the anchor reward gate retires the mirror', async function () {
        ar.isAnchorRewardActive = () => true;
        const pub = makePublisher('verified');

        await apply(pub, 'regtest');

        expect(pub.rewards).to.deep.equal([]);
        expect(pub.bindings).to.deep.equal([]);
    });
}

describe('BUNDLE_DONE publisher binding gate', function () {
    let savedAnchorRewardActive;

    beforeEach(function () {
        savedAnchorRewardActive = ar.isAnchorRewardActive;
        ar.isAnchorRewardActive = () => false;
    });

    afterEach(function () {
        ar.isAnchorRewardActive = savedAnchorRewardActive;
    });

    registerGateRowCase();
    registerBindingVerdictCases();
    registerLegacyMirrorCases();
    registerRetiredMirrorCase();
});
