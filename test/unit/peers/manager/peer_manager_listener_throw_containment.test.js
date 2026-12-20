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

// handleInbound runs under the socket's 'message' event, where a throw is an uncaught
// exception that exits the hub. A listener that throws must not escape it, must not
// starve the listeners after it, and must not stop the relay; an envelope typed with an
// inherited Object.prototype name is dropped before any listener or relay sees it.
const sinon = require('sinon');
const { expect } = require('chai');
const PeerManager = require('../../../../src/peers/manager');
const { DB_METHODS } = require('../../../helpers/mockHub');
const { buildMesh } = require('../../oracle/oracle_batch_signer.test.js');

const PEER = 'ws://peer:10001';
let pm;
let seq = 0;

function frame(type, data) {
    seq += 1;
    return JSON.stringify({ id: 'contain-' + seq, type, sender: PEER, timestamp: Date.now(), data: data || { x: 1 } });
}

function peerSocket() {
    return { _peerAddr: PEER, _remoteIp: '10.0.0.9' };
}

function registerListenerFaults() {
    it('contains a throwing message listener, runs the next one and still relays', function () {
        let relay = sinon.stub(pm, 'relay');
        let seen = [];
        pm.on('message', () => { throw new TypeError('listener fault'); });
        pm.on('message', (env) => seen.push(env.type));
        expect(() => pm.handleInbound(peerSocket(), frame('XPRICEB_SIGN'), PEER)).to.not.throw();
        expect(seen).to.deep.equal(['XPRICEB_SIGN']);
        expect(relay.calledOnce).to.equal(true);
    });

    it('contains a throwing heartbeat listener', function () {
        let relay = sinon.stub(pm, 'relay');
        pm.on('heartbeat', () => { throw new Error('heartbeat fault'); });
        expect(() => pm.handleInbound(peerSocket(), frame('HEARTBEAT', {}), PEER)).to.not.throw();
        expect(relay.calledOnce).to.equal(true);
    });

    it('contains a throwing capability listener', function () {
        let relay = sinon.stub(pm, 'relay');
        pm.on('capability', () => { throw new Error('capability fault'); });
        expect(() => pm.handleInbound(peerSocket(), frame('CAPABILITY_ACTIVATED'), PEER)).to.not.throw();
        expect(relay.calledOnce).to.equal(true);
    });

    it('still removes a once listener after it fires', function () {
        sinon.stub(pm, 'relay');
        let fired = 0;
        pm.once('message', () => { fired += 1; });
        pm.handleInbound(peerSocket(), frame('XPRICEB_SIGN'), PEER);
        pm.handleInbound(peerSocket(), frame('XPRICEB_SIGN'), PEER);
        expect(fired).to.equal(1);
        expect(pm.listenerCount('message')).to.equal(0);
    });
}

function registerInheritedTypes() {
    it('drops an inherited Object.prototype type before listeners and relay', function () {
        let relay = sinon.stub(pm, 'relay');
        let seen = 0;
        pm.on('message', () => { seen += 1; });
        for (let type of Object.getOwnPropertyNames(Object.prototype)) {
            expect(() => pm.handleInbound(peerSocket(), frame(type), PEER), type).to.not.throw();
        }
        expect(seen).to.equal(0);
        expect(relay.called).to.equal(false);
    });

    it('survives a constructor-typed envelope with the real batch signer attached', function () {
        let relay = sinon.stub(pm, 'relay');
        let mesh = buildMesh(4);
        let signer = mesh.nodes[0].signer;
        signer.stop();
        signer.peerManager = pm;
        signer.start();
        let seen = 0;
        pm.on('message', () => { seen += 1; });
        try {
            for (let type of ['constructor', 'toString', '__proto__', 'hasOwnProperty', 'valueOf']) {
                expect(() => pm.handleInbound(peerSocket(), frame(type), PEER), type).to.not.throw();
            }
            pm.handleInbound(peerSocket(), frame('XPRICEB_FILL', { first_round: 1 }), PEER);
            expect(seen).to.equal(1);
            expect(relay.calledOnce).to.equal(true);
        } finally {
            signer.stop();
            mesh.stop();
        }
    });
}

function registerHonestPath() {
    it('delivers an honest type to every listener and relays it once', function () {
        let relay = sinon.stub(pm, 'relay');
        let seen = [];
        pm.on('message', (env) => seen.push('a:' + env.type));
        pm.on('message', (env) => seen.push('b:' + env.type));
        pm.handleInbound(peerSocket(), frame('PBFT_PREPARE'), PEER);
        expect(seen).to.deep.equal(['a:PBFT_PREPARE', 'b:PBFT_PREPARE']);
        expect(relay.calledOnce).to.equal(true);
    });
}

describe('PeerManager inbound listener containment', function () {
    beforeEach(function () {
        pm = new PeerManager({
            P2P_VALIDATOR_ADDR: 'ws://self:10001',
            P2P_PORT: 0,
            P2P_HOST: '127.0.0.1',
            SEED_NODES: [],
            REQUIRE_SIGNATURES: false,
            P2P_MSG_DEDUP_TTL: 60000
        }, { ...DB_METHODS, doQuery: sinon.stub().resolves([]) });
    });
    afterEach(function () {
        sinon.restore();
    });

    registerListenerFaults();
    registerInheritedTypes();
    registerHonestPath();
});
