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

const { expect } = require('chai');
const sinon = require('sinon');
const ValidatorIdentity = require('../../../../src/validators/identity.js');
const gateRegistry = require('../../../../src/consensus/gate_registry.js');
const NetworkBinding = require('../../../../src/peers/gossip/network_binding.js');
const PeerMessages = require('../../../../src/peers/gossip/messages.js');
const PeerManager = require('../../../../src/peers/manager.js');
const observability = require('../../../../src/observability');

const KEY = 'peers/gossip/network_binding.ENVELOPE_NETWORK_BINDING_ACTIVATION';
const REGTEST_ENV = 'REGTEST_ENVELOPE_NETWORK_BINDING_AT';
const ACTIVATION_SECONDS = 1000;
const DAY_SECONDS = 24 * 60 * 60;
let identity;

function loadModules() {
    sinon.stub(gateRegistry, 'activeAt').callsFake(
        function activeAt(key, network, coin, height, time) {
            expect(key).to.equal(KEY);
            expect(network).to.be.oneOf(['mainnet', 'testnet']);
            expect(coin).to.equal(null);
            expect(height).to.equal(null);
            return Number(time) >= ACTIVATION_SECONDS;
        }
    );
    return { NetworkBinding, PeerMessages };
}

function peer(PeerMessages, network) {
    const pm = new PeerMessages();
    pm.config = { HUB_NETWORK: network };
    pm.validatorAddr = 'validator-a';
    pm.identity = identity;
    pm.requireSigs = true;
    pm.denyPubkeys = new Set();
    pm.effectiveSignerSet = new Set([identity.getPubkeyHex()]);
    pm.validatorPubkeys = new Map([['validator-a', identity.getPubkeyHex()]]);
    return pm;
}

function buildAt(pm, type, at) {
    const clock = sinon.stub(Date, 'now').returns(at);
    try { return pm.buildEnvelope(type, { seq: 7, configDigest: 'same' }); }
    finally { clock.restore(); }
}

function legacyEnvelope(type, at, withCarriedKey = true, data) {
    const envelope = {
        id: 'legacy-' + type,
        type,
        sender: 'validator-a',
        timestamp: at,
        data: data || { seq: 7, configDigest: 'same' }
    };
    if (withCarriedKey) envelope.sig_pubkey = identity.getPubkeyHex();
    envelope.sig = identity.sign(ValidatorIdentity.getLegacySignablePayload(envelope));
    return envelope;
}

function addNetworkSignature(envelope, network) {
    envelope.net = network;
    envelope.net_sig = identity.signEnvelope(envelope);
    return envelope;
}

function livePeerManager(network = 'regtest') {
    const pm = new PeerManager({
        HUB_NETWORK: network, P2P_VALIDATOR_ADDR: 'validator-self',
        REQUIRE_SIGNATURES: true, P2P_MSG_DEDUP_TTL: 60000
    }, null);
    pm.setValidatorPubkeys(new Map([['validator-a', identity.getPubkeyHex()]]));
    pm.setEffectiveSignerSet(new Set([identity.getPubkeyHex()]));
    return pm;
}

function stubBindingAge(seconds) {
    const activation = Math.floor(Date.now() / 1000) - seconds;
    sinon.stub(gateRegistry, 'activeAt').callsFake((key, network, coin, height, time) => {
        expect(key).to.equal(KEY);
        expect(network).to.be.oneOf(['mainnet', 'testnet']);
        expect(coin).to.equal(null);
        expect(height).to.equal(null);
        return Number(time) >= activation;
    });
}

function inboundSocket() {
    return {
        _peerAddr: null, _remoteIp: 'peer-ip', readyState: 1,
        bufferedAmount: 0, send: sinon.stub(), close: sinon.stub()
    };
}

function registerHooks() {
    let savedRegtestActivation;

    before(function () {
        identity = new ValidatorIdentity(ValidatorIdentity.generate().privkeyHex);
    });

    beforeEach(function () { savedRegtestActivation = process.env[REGTEST_ENV]; });

    afterEach(function () {
        if (savedRegtestActivation === undefined) delete process.env[REGTEST_ENV];
        else process.env[REGTEST_ENV] = savedRegtestActivation;
        sinon.restore();
    });
}

describe('gossip envelope network binding', function () {
    registerHooks();

    it('registers one time activation that is dark on public networks and active on regtest', function () {
        expect(gateRegistry.get(KEY)).to.deep.equal({
            mainnet: gateRegistry.UNARMED,
            testnet: gateRegistry.UNARMED,
            regtest: 0
        });
        expect(gateRegistry.activeAt(KEY, 'mainnet', null, null, 9999999998)).to.equal(false);
        expect(gateRegistry.activeAt(KEY, 'regtest', null, null, 0)).to.equal(true);
    });

    it('defaults an unset or empty regtest override to genesis', function () {
        delete process.env[REGTEST_ENV];
        expect(gateRegistry.get(KEY).regtest).to.equal(0);
        process.env[REGTEST_ENV] = '';
        expect(gateRegistry.get(KEY).regtest).to.equal(0);
    });

    it('makes off, inert, and unarmed keep the regtest gate dark', function () {
        for (const value of ['off', 'inert', 'unarmed']) {
            process.env[REGTEST_ENV] = value;
            expect(gateRegistry.get(KEY).regtest).to.equal(gateRegistry.UNARMED);
            expect(gateRegistry.activeAt(KEY, 'regtest', null, null,
                Math.floor(Date.now() / 1000))).to.equal(false);
        }
    });

    it('uses a non-negative integer as the regtest activation time', function () {
        process.env[REGTEST_ENV] = '1234567890';
        expect(gateRegistry.get(KEY).regtest).to.equal(1234567890);
        expect(gateRegistry.activeAt(KEY, 'regtest', null, null, 1234567889)).to.equal(false);
        expect(gateRegistry.activeAt(KEY, 'regtest', null, null, 1234567890)).to.equal(true);
    });

    it('warns for junk and keeps the regtest gate armed at genesis', function () {
        const warning = sinon.stub(process, 'emitWarning');
        process.env[REGTEST_ENV] = 'tomorrow';
        expect(gateRegistry.get(KEY).regtest).to.equal(0);
        expect(gateRegistry.get(KEY).regtest).to.equal(0);
        expect(warning.calledOnce).to.equal(true);
        expect(warning.firstCall.args[0]).to.include(REGTEST_ENV + '=\"tomorrow\"');
    });

    it('does not change mainnet or testnet values when the regtest override changes', function () {
        for (const value of ['off', '1700000000', 'junk']) {
            process.env[REGTEST_ENV] = value;
            const row = gateRegistry.get(KEY);
            expect(row.mainnet).to.equal(gateRegistry.UNARMED);
            expect(row.testnet).to.equal(gateRegistry.UNARMED);
        }
    });
});

describe('gossip envelope network binding', function () {
    registerHooks();

    it('accepts a v1.0.10-shaped legacy envelope on regtest while the gate is off', function () {
        process.env[REGTEST_ENV] = 'off';
        const receiver = peer(PeerMessages, 'regtest');
        const outcome = {};
        expect(receiver.verifySignature(legacyEnvelope('PBFT_COMMIT', Date.now()), outcome)).to.equal(true);
        expect(outcome).not.to.have.property('legacySoftware');
        expect(outcome).not.to.have.property('reason');
    });

    it('keeps envelope shape and signed bytes identical below activation', function () {
        const { PeerMessages } = loadModules();
        const sender = peer(PeerMessages, 'mainnet');
        const envelope = buildAt(sender, 'PBFT_COMMIT', (ACTIVATION_SECONDS - 1) * 1000);
        expect(envelope).not.to.have.property('net');
        expect(envelope).not.to.have.property('net_sig');
        expect(ValidatorIdentity.verify(
            ValidatorIdentity.getLegacySignablePayload(envelope),
            envelope.sig, identity.getPubkeyHex())).to.equal(true);
    });

    it('accepts a bound envelope only on the network that signed it', function () {
        const { PeerMessages } = loadModules();
        const sender = peer(PeerMessages, 'mainnet');
        const mainnet = peer(PeerMessages, 'mainnet');
        const testnet = peer(PeerMessages, 'testnet');
        const envelope = buildAt(sender, 'PBFT_COMMIT', ACTIVATION_SECONDS * 1000);
        expect(envelope.net).to.equal('mainnet');
        expect(mainnet.verifySignature(envelope, {})).to.equal(true);
        const outcome = {};
        const verify = sinon.spy(ValidatorIdentity, 'verify');
        expect(testnet.verifySignature(envelope, outcome)).to.equal(false);
        expect(outcome.reason).to.equal('wrong_network');
        expect(verify.callCount).to.equal(0);
    });

    it('rejects a changed network through the network-bound signature', function () {
        const { PeerMessages } = loadModules();
        const sender = peer(PeerMessages, 'mainnet');
        const receiver = peer(PeerMessages, 'testnet');
        const envelope = buildAt(sender, 'PBFT_COMMIT', ACTIVATION_SECONDS * 1000);
        envelope.net = 'testnet';
        expect(receiver.verifySignature(envelope, {})).to.equal(false);
    });

    it('accepts and identifies old software during the compatibility window', function () {
        const { PeerMessages } = loadModules();
        const receiver = peer(PeerMessages, 'mainnet');
        const envelope = legacyEnvelope('PBFT_COMMIT', ACTIVATION_SECONDS * 1000);
        const outcome = {};
        expect(receiver.verifySignature(envelope, outcome)).to.equal(true);
        expect(outcome).to.include({ legacySoftware: true, diagnosticOnly: false });
    });
});

describe('gossip envelope network binding', function () {
    registerHooks();

    it('rejects an old consensus vote after the window but retains its diagnostic heartbeat', function () {
        const { PeerMessages } = loadModules();
        const receiver = peer(PeerMessages, 'mainnet');
        const at = (ACTIVATION_SECONDS + DAY_SECONDS) * 1000;
        const commitOutcome = {};
        expect(receiver.verifySignature(legacyEnvelope('PBFT_COMMIT', at), commitOutcome)).to.equal(false);
        expect(commitOutcome.reason).to.equal('old_software');
        const heartbeatOutcome = {};
        expect(receiver.verifySignature(legacyEnvelope('HEARTBEAT', at), heartbeatOutcome)).to.equal(true);
        expect(heartbeatOutcome).to.include({ legacySoftware: true, diagnosticOnly: true });
    });

    it('keeps heartbeats flowing in both directions across a mixed-version window', function () {
        const { PeerMessages } = loadModules();
        const upgraded = peer(PeerMessages, 'mainnet');
        const at = ACTIVATION_SECONDS * 1000;
        const newHeartbeat = buildAt(upgraded, 'HEARTBEAT', at);
        expect(ValidatorIdentity.verify(
            ValidatorIdentity.getLegacySignablePayload(newHeartbeat),
            newHeartbeat.sig, identity.getPubkeyHex())).to.equal(true);
        const outcome = {};
        expect(upgraded.verifySignature(legacyEnvelope('HEARTBEAT', at), outcome)).to.equal(true);
        expect(outcome.legacySoftware).to.equal(true);
    });

    it('applies the same network check on the legacy registry verification path', function () {
        const { PeerMessages } = loadModules();
        const receiver = peer(PeerMessages, 'mainnet');
        const at = ACTIVATION_SECONDS * 1000;
        const envelope = addNetworkSignature(legacyEnvelope('PBFT_COMMIT', at, false), 'mainnet');
        expect(receiver.verifySignature(envelope, {})).to.equal(true);
        const wrong = Object.assign({}, envelope, { net: 'testnet' });
        const outcome = {};
        expect(receiver.verifySignature(wrong, outcome)).to.equal(false);
        expect(outcome.reason).to.equal('wrong_network');
    });
});

describe('gossip envelope network binding', function () {
    registerHooks();

    it('keeps a legacy heartbeat live with an old-software alarm but never dispatches a cross-network vote', function () {
        stubBindingAge(60 * 60);
        const pm = livePeerManager('mainnet');
        const ws = { _peerAddr: 'validator-a', _remoteIp: 'peer-ip', send: sinon.stub(), close: sinon.stub() };
        const messages = [];
        pm.on('message', envelope => messages.push(envelope));
        const warn = sinon.stub(observability.getLogger(), 'warn');
        const at = Date.now();
        const replay = addNetworkSignature(legacyEnvelope('PBFT_COMMIT', at), 'testnet');
        pm.handleInbound(ws, JSON.stringify(replay), 'validator-a');
        expect(messages).to.deep.equal([]);
        expect(warn.calledWithMatch('Network mismatch')).to.equal(true);

        pm.handleInbound(ws, JSON.stringify(legacyEnvelope('HEARTBEAT', at)), 'validator-a');
        expect(messages.map(envelope => envelope.type)).to.deep.equal(['HEARTBEAT']);
        expect(warn.calledWithMatch('running old software without network-bound signatures')).to.equal(true);
        expect(warn.calledWithMatch('Invalid signature')).to.equal(false);
    });

    it('keeps a stripped strict heartbeat alarm-only with no peer or gossip side effects', function () {
        stubBindingAge(3 * DAY_SECONDS);
        const pm = livePeerManager('mainnet');
        const data = { rules: 'ab'.repeat(32), version: '9.9.9' };
        const heartbeat = addNetworkSignature(legacyEnvelope('HEARTBEAT', Date.now(), true, data), 'testnet');
        delete heartbeat.net;
        delete heartbeat.net_sig;
        const ws = inboundSocket();
        const messages = [];
        const heartbeats = [];
        pm.on('message', envelope => messages.push(envelope));
        pm.on('heartbeat', (...args) => heartbeats.push(args));
        const relay = sinon.stub(pm, 'relay');
        const recordPeer = sinon.spy(pm, 'recordPeer');
        const noteRules = sinon.spy(pm, 'notePeerRules');
        const warn = sinon.stub(observability.getLogger(), 'warn');

        pm.handleInbound(ws, JSON.stringify(heartbeat), null);

        expect(warn.calledWithMatch('alarm only')).to.equal(true);
        expect(ws._peerAddr).to.equal(null);
        expect(pm.peers.size).to.equal(0);
        expect(pm.getHubAdvertisements()).to.deep.equal([]);
        expect(pm.getConsensusRulesReport().peers).to.deep.equal([]);
        expect(messages).to.deep.equal([]);
        expect(heartbeats).to.deep.equal([]);
        expect(pm.seenIds.has(heartbeat.id)).to.equal(false);
        expect(recordPeer.called).to.equal(false);
        expect(noteRules.called).to.equal(false);
        expect(relay.called).to.equal(false);
    });
});

describe('gossip envelope network binding', function () {
    registerHooks();

    it('authenticates strict legacy messages before classifying old software', function () {
        stubBindingAge(3 * DAY_SECONDS);
        const pm = livePeerManager('mainnet');
        const ws = inboundSocket();
        const warn = sinon.stub(observability.getLogger(), 'warn');
        const badSignature = legacyEnvelope('PBFT_COMMIT', Date.now());
        badSignature.sig = 'ff'.repeat(64);
        const unknownKey = legacyEnvelope('PBFT_PREPARE', Date.now());
        unknownKey.sig_pubkey = 'cc'.repeat(32);

        pm.handleInbound(ws, JSON.stringify(badSignature), null);
        pm.handleInbound(ws, JSON.stringify(unknownKey), null);

        const lines = warn.args.map(args => String(args[0]));
        expect(lines.some(line => line.includes('Invalid signature from validator-a'))).to.equal(true);
        expect(lines.some(line => line.includes('sender not in signer set'))).to.equal(true);
        expect(lines.some(line => line.includes('running old software'))).to.equal(false);
        expect(ws._peerAddr).to.equal(null);
        expect(pm.peers.size).to.equal(0);
    });
});
