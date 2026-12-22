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

const sinon = require('sinon');
const { expect } = require('chai');
const WebSocket = require('ws');
const ValidatorIdentity = require('../../../../src/validators/identity');
const PeerManager = require('../../../../src/peers/manager');
const { DB_METHODS } = require('../../../helpers/mockHub');

const RELAYER = 'ws://relayer:10001';
const FAULTY = 'ws://faulty:10001';
let pm;
let relayerIdentity;
let faultyIdentity;
let seq;

function signedFrame(identity, sender, id) {
    const envelope = {
        id,
        type: 'PBFT_COMMIT',
        sender,
        timestamp: Date.now(),
        data: { seq: 7, configDigest: 'digest' },
        sig_pubkey: identity.getPubkeyHex()
    };
    envelope.sig = identity.signEnvelope(envelope);
    return envelope;
}

function deliver(envelope, relayer = RELAYER) {
    pm.handleInbound({ _peerAddr: relayer, _remoteIp: '192.0.2.10' },
        JSON.stringify(envelope), relayer);
}

function managerFor(addr) {
    const manager = new PeerManager({
        P2P_VALIDATOR_ADDR: addr,
        P2P_PORT: 0,
        P2P_HOST: '127.0.0.1',
        SEED_NODES: [],
        REQUIRE_SIGNATURES: true,
        P2P_MSG_DEDUP_TTL: 60000
    }, { ...DB_METHODS, doQuery: sinon.stub().resolves([]) });
    manager.setEffectiveSignerSet(new Set([relayerIdentity, faultyIdentity]
        .map(identity => identity.getPubkeyHex().toLowerCase())));
    manager.setValidatorPubkeys(new Map([
        [RELAYER, relayerIdentity.getPubkeyHex()],
        [FAULTY, faultyIdentity.getPubkeyHex()]
    ]));
    return manager;
}

// The honest hub in the middle, with a wider budget than the receiver so that it
// forwards the whole flood. Everything it sends the receiver is captured.
function relayerHub(frames) {
    const hub = managerFor(RELAYER);
    hub.setIdentity(relayerIdentity);
    hub.peers.set(FAULTY, { inbound: true, validatorAddr: FAULTY, lastSeen: 0 });
    hub.peers.set('ws://self:10001', {
        validatorAddr: 'ws://self:10001', lastSeen: 0,
        ws: { readyState: WebSocket.OPEN, bufferedAmount: 0, send: raw => frames.push(raw) }
    });
    return hub;
}

function registerRelayedFlood() {
    it('charges a relayed flood to its signer and still emits the relayer vote', function () {
        const seen = [];
        pm.on('message', envelope => seen.push(envelope.sender));
        for (let i = 0; i < 3; i++) deliver(signedFrame(faultyIdentity, FAULTY, 'faulty-' + (++seq)));
        deliver(signedFrame(relayerIdentity, RELAYER, 'relayer-' + (++seq)));

        expect(seen).to.deep.equal([FAULTY, FAULTY, RELAYER]);
        expect(pm.relay.callCount).to.equal(3);
        expect(pm.signerMsgCounts.get('signer:' + faultyIdentity.getPubkeyHex()).count).to.equal(3);
    });

    it('keeps the relayer vote when the flood arrives through a real relay', function () {
        const frames = [];
        const hub = relayerHub(frames);
        for (let i = 0; i < 5; i++) {
            hub.handleInbound({ _peerAddr: FAULTY, _remoteIp: '192.0.2.20' },
                JSON.stringify(signedFrame(faultyIdentity, FAULTY, 'relayed-' + i)), FAULTY);
        }
        hub.broadcast('PBFT_COMMIT', { seq: 7, configDigest: 'digest' });
        expect(frames).to.have.lengthOf(6);
        expect(frames.slice(0, 5).every(raw => JSON.parse(raw).relay_auth.sender === RELAYER)).to.equal(true);

        const seen = [];
        pm.on('message', envelope => seen.push(envelope.sender));
        const socket = { _peerAddr: RELAYER, _remoteIp: '192.0.2.10' };
        for (const raw of frames) pm.handleInbound(socket, raw, RELAYER);
        expect(seen).to.deep.equal([FAULTY, FAULTY, RELAYER]);
    });
}

function registerLinkGuard() {
    it('widens the link guard only while every message must be signed', function () {
        const unsigned = id => ({ id, type: 'PBFT_COMMIT', sender: FAULTY, timestamp: Date.now(), data: {} });
        pm.requireSigs = false;
        for (let i = 0; i < 5; i++) deliver(unsigned('unsigned-' + i));
        expect(pm.relay.callCount).to.equal(pm.knownMsgRateLimit);

        pm.requireSigs = true;
        expect(pm.verifySignature(unsigned('signed-mode'), {})).to.equal(false);
        for (const identity of [relayerIdentity, faultyIdentity]) {
            const verdict = {};
            expect(pm.verifySignature(signedFrame(identity, 'ws://unregistered:10001', 'v'), verdict)).to.equal(true);
            expect(verdict.verifiedKey).to.equal(identity.getPubkeyHex().toLowerCase());
        }
    });
}

function registerSignerBudget() {
    it('does not charge a duplicate to the signer budget', function () {
        const envelope = signedFrame(faultyIdentity, FAULTY, 'duplicate');
        deliver(envelope);
        deliver(envelope, 'ws://second-relayer:10001');

        expect(pm.signerMsgCounts.get('signer:' + faultyIdentity.getPubkeyHex()).count).to.equal(1);
        expect(pm.relay.calledOnce).to.equal(true);
    });

    it('shares one budget across unregistered sender names signed by one key', function () {
        pm.setValidatorPubkeys(new Map([[RELAYER, relayerIdentity.getPubkeyHex()]]));
        deliver(signedFrame(faultyIdentity, 'ws://alias-one:10001', 'alias-1'));
        deliver(signedFrame(faultyIdentity, 'ws://alias-two:10001', 'alias-2'));
        deliver(signedFrame(faultyIdentity, 'ws://alias-three:10001', 'alias-3'));

        expect(pm.relay.callCount).to.equal(2);
        expect(pm.signerMsgCounts.get('signer:' + faultyIdentity.getPubkeyHex()).count).to.equal(3);
    });

    it('does not let untrusted link-key churn evict a signer budget', function () {
        const signerKey = 'signer:' + faultyIdentity.getPubkeyHex();
        pm.dedupCacheMax = 2;
        expect(pm.checkSignerRate(signerKey, 2)).to.equal(true);
        pm.checkMsgRate('192.0.2.1', 10);
        pm.checkMsgRate('192.0.2.2', 10);
        pm.checkMsgRate('192.0.2.3', 10);

        expect(pm.signerMsgCounts.get(signerKey).count).to.equal(1);
        expect(pm.checkSignerRate(signerKey, 2)).to.equal(true);
        expect(pm.checkSignerRate(signerKey, 2)).to.equal(false);
    });
}

describe('PeerManager relayed origin rate limit', function () {
    beforeEach(function () {
        relayerIdentity = new ValidatorIdentity(ValidatorIdentity.generate().privkeyHex);
        faultyIdentity = new ValidatorIdentity(ValidatorIdentity.generate().privkeyHex);
        pm = managerFor('ws://self:10001');
        pm.peers.set(RELAYER, { inbound: true, validatorAddr: RELAYER, lastSeen: 0 });
        pm.knownMsgRateLimit = 2;
        sinon.stub(pm, 'relay');
        seq = 0;
    });

    afterEach(function () { sinon.restore(); });

    registerRelayedFlood();
    registerLinkGuard();
    registerSignerBudget();
});
