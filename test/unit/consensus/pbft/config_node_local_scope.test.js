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
const ConfigParams = require('../../../../src/hub/config_params.js');
const { createMockHub } = require('../../../helpers/mockHub');
const { VALIDATORS_4, VALIDATORS_7, makeFederationSnapshot } = require('../../../helpers/fixtures');

const SEQ = 28;
const NODE_LOCAL_KEYS = ['host', 'port', 'service_port', 'db_host', 'db_port', 'name', 'user', 'pass', 'self_sync', 'hub_url'];
const HOSTILE = { bitcoin: { mainnet: { 'xchain-indexer': { host: 'evil.example', port: '80', user: 'x', pass: 'x' } } } };
const SHARED = { bitcoin: { mainnet: { fees: { GAS_PRICE: '5' } } } };

function mixedDocument() {
    return {
        bitcoin: {
            mainnet: {
                'xchain-indexer': { host: 'indexer', port: '8080', db_host: 'mariadb', user: 'idx', pass: 'secret-pass' },
                fees: { GAS_PRICE: '7', STAKING: { COOLDOWN_BLOCKS: 1 }, UNKNOWN_KEY: 'x' }
            }
        }
    };
}

function paramsHub(consensus) {
    const hub = new ConfigParams();
    hub.db = { setParams: sinon.stub().resolves() };
    hub.consensus = consensus;
    return hub;
}

function writtenParamNames(hub) {
    return hub.db.setParams.getCalls().flatMap((call) => call.args[0].map((row) => row.paramName));
}

function proposedKeys(config) {
    const keys = [];
    for (const coin of Object.values(config)) {
        for (const network of Object.values(coin)) {
            for (const module of Object.values(network)) keys.push(...Object.keys(module));
        }
    }
    return keys;
}

function registerUpdateConfigSplitTests() {
    it('writes node-local keys locally and proposes only shared params', async function () {
        const propose = sinon.stub().resolves(true);
        const hub = paramsHub({ propose });
        expect(await hub.addParametersFromJson(mixedDocument())).to.equal(true);
        expect(propose.calledOnce).to.equal(true);
        const proposed = propose.firstCall.args[0];
        expect(proposedKeys(proposed).sort()).to.deep.equal(['GAS_PRICE', 'STAKING']);
        expect(JSON.stringify(proposed)).to.not.include('secret-pass');
        expect(writtenParamNames(hub).sort()).to.deep.equal(['db_host', 'host', 'pass', 'port', 'user']);
    });

    it('never calls propose for a document of node-local keys only', async function () {
        const propose = sinon.stub().resolves(true);
        const hub = paramsHub({ propose });
        await hub.addParametersFromJson({ bitcoin: { mainnet: { decoder: { host: 'decoder', pass: 'p' } } } });
        expect(propose.called).to.equal(false);
        expect(writtenParamNames(hub).sort()).to.deep.equal(['host', 'pass']);
    });

    it('keeps the local rows when the proposal is refused', async function () {
        const propose = sinon.stub().rejects(new Error('Not the leader for seq 3'));
        const hub = paramsHub({ propose });
        let error = null;
        try { await hub.addParametersFromJson(mixedDocument()); } catch (err) { error = err; }
        expect(error && error.message).to.equal('Not the leader for seq 3');
        expect(writtenParamNames(hub)).to.include('host');
    });
}

function followerFixture() {
    const identity = {
        getPubkeyHex: sinon.stub().returns(VALIDATORS_7[1].pubkey),
        sign: sinon.stub().returns('bb'.repeat(64)),
        signEnvelope: sinon.stub().returns('cc'.repeat(64))
    };
    const validatorPubkeys = new Map(VALIDATORS_7.map((v) => [v.addr, v.pubkey]));
    const hub = createMockHub({ network: 'mainnet', validatorAddr: VALIDATORS_7[1].addr, identity, validatorPubkeys });
    hub.resolveBtcLatestBlock = sinon.stub().resolves(100);
    hub.capabilitySnapshot = { getQuorum: sinon.stub().returns(3) };
    const consensus = new Consensus(hub);
    consensus.setValidatorSet(VALIDATORS_7);
    sinon.stub(consensus, 'lockSnapshot').resolves({ snapshot: makeFederationSnapshot(VALIDATORS_4, 100), weighted: false });
    return { hub, consensus };
}

function prePrepare(consensus, config) {
    return {
        type: 'PBFT_PRE_PREPARE',
        sender: VALIDATORS_7[0].addr,
        sig_pubkey: VALIDATORS_7[0].pubkey,
        data: { seq: SEQ, view: 0, config, configDigest: consensus.digest(config), btcBlockHeight: 100 }
    };
}

function prepareCount(hub) {
    return hub._peerManager.broadcast.getCalls().filter((call) => call.args[0] === 'PBFT_PREPARE').length;
}

function registerBlobSchemaFollowerTests(getState) {
    it('refuses malformed blobs before PREPARE on mainnet and regtest', async function () {
        const { hub, consensus } = getState();
        for (const network of ['mainnet', 'regtest']) {
            hub.network = network;
            const config = { bitcoin: { testnet: { fees: { GAS_SCHEDULE: '{"constructor":{}}' } } } };
            await consensus.handlePrePrepare(prePrepare(consensus, config));
            expect(consensus.pendingProposals.size).to.equal(0);
            expect(prepareCount(hub)).to.equal(0);
        }
    });

    it('preserves malformed blob peer admission on unarmed testnet', async function () {
        const { hub, consensus } = getState();
        hub.network = 'testnet';
        const config = { bitcoin: { testnet: { fees: { GAS_SCHEDULE: 'not JSON' } } } };
        await consensus.handlePrePrepare(prePrepare(consensus, config));
        expect(consensus.pendingProposals.has(SEQ)).to.equal(true);
        expect(prepareCount(hub)).to.equal(1);
    });

    it('refuses malformed blobs before broadcasting a leader proposal', async function () {
        const { hub, consensus } = getState();
        const config = { bitcoin: { mainnet: { fees: { STAKING: { unexpected: 1 } } } } };
        await require('node:assert/strict').rejects(consensus.propose(config), /config blob/);
        expect(hub._peerManager.broadcast.called).to.equal(false);
        expect(hub.applyConfig.called).to.equal(false);
    });
}

function registerFollowerTests(getState) {
    registerBlobSchemaFollowerTests(getState);

    it('PREPAREs a round that carries only shared params', async function () {
        const { hub, consensus } = getState();
        await consensus.handlePrePrepare(prePrepare(consensus, SHARED));
        expect(consensus.pendingProposals.has(SEQ)).to.equal(true);
        expect(prepareCount(hub)).to.equal(1);
    });

    it('refuses to PREPARE a round that carries hosts or credentials', async function () {
        const { hub, consensus } = getState();
        await consensus.handlePrePrepare(prePrepare(consensus, HOSTILE));
        expect(consensus.pendingProposals.has(SEQ)).to.equal(false);
        expect(prepareCount(hub)).to.equal(0);
    });

    it('applies only shared params from a committed round', async function () {
        const { hub, consensus } = getState();
        await consensus.applyConfig(mixedDocument());
        const applied = hub.applyConfig.firstCall.args[0];
        expect(proposedKeys(applied).filter((key) => NODE_LOCAL_KEYS.includes(key))).to.deep.equal([]);
        expect(applied.bitcoin.mainnet.fees.GAS_PRICE).to.equal('7');
    });

    it('refuses to propose node-local keys and broadcasts nothing', async function () {
        const { hub, consensus } = getState();
        let error = null;
        try { await consensus.propose(HOSTILE); } catch (err) { error = err; }
        expect(error && error.message).to.match(/node-local/i);
        expect(consensus.lockSnapshot.called).to.equal(false);
        expect(hub._peerManager.broadcast.called).to.equal(false);
        expect(hub.applyConfig.called).to.equal(false);
    });
}

describe('Config consensus keeps node-local keys off the wire', function () {
    let state = null;

    beforeEach(function () { state = followerFixture(); });

    afterEach(function () {
        for (const proposal of state.consensus.pendingProposals.values()) {
            if (proposal && proposal.timer) clearTimeout(proposal.timer);
        }
        sinon.restore();
    });

    describe('updateconfig split', registerUpdateConfigSplitTests);
    describe('PBFT rounds', function () { registerFollowerTests(() => state); });
});
