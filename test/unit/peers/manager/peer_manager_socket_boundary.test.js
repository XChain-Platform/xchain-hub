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

// A throw out of a socket 'message' listener is an uncaught exception, which exits the
// hub. JSON.parse accepts nesting that JSON.stringify overflows the stack on, and the
// signed payload is serialized before its signature is judged, so naming a member's
// public key was enough to reach that throw without holding any key.
const sinon = require('sinon');
const { expect } = require('chai');
const WebSocket = require('ws');
const PeerManager = require('../../../../src/peers/manager');
const ValidatorIdentity = require('../../../../src/validators/identity');
const { DB_METHODS } = require('../../../helpers/mockHub');

const DEPTH = 100000;
let pm, member;

function nestedFrame() {
    return '{"id":"deep","type":"PBFT_PREPARE","sender":"ws://nobody:10001","timestamp":' + Date.now() +
        ',"sig_pubkey":"' + member.getPubkeyHex() + '","sig":"' + '00'.repeat(64) + '","data":{"a":' +
        '['.repeat(DEPTH) + ']'.repeat(DEPTH) + '}}';
}

function honestFrame(id) {
    const envelope = {
        id, type: 'PBFT_COMMIT', sender: 'ws://member:10001', timestamp: Date.now(),
        data: { seq: 1 }, sig_pubkey: member.getPubkeyHex()
    };
    envelope.sig = member.signEnvelope(envelope);
    return JSON.stringify(envelope);
}

describe('PeerManager socket boundary', function () {
    beforeEach(function () {
        member = new ValidatorIdentity(ValidatorIdentity.generate().privkeyHex);
        pm = new PeerManager({
            P2P_VALIDATOR_ADDR: 'ws://self:10001', P2P_PORT: 0, P2P_HOST: '127.0.0.1',
            SEED_NODES: [], REQUIRE_SIGNATURES: true, P2P_MSG_DEDUP_TTL: 60000
        }, { ...DB_METHODS, doQuery: sinon.stub().resolves([]) });
        pm.setEffectiveSignerSet(new Set([member.getPubkeyHex().toLowerCase()]));
        pm.setValidatorPubkeys(new Map());
    });

    afterEach(async function () {
        await pm.stop();
        sinon.restore();
    });

    it('drops an over-nested frame on a real inbound socket and keeps serving it', async function () {
        await pm.start();
        const seen = [];
        const delivered = new Promise(resolve => pm.on('message', envelope => { seen.push(envelope.id); resolve(); }));
        const client = new WebSocket('ws://127.0.0.1:' + pm.httpServer.address().port);
        await new Promise((resolve, reject) => { client.on('open', resolve); client.on('error', reject); });
        client.send(nestedFrame());
        client.send(honestFrame('after'));
        await delivered;
        client.terminate();
        expect(seen).to.deep.equal(['after']);
    });
});
