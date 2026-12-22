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

// The batch signer dispatches a peer-chosen envelope type through its handler map. An
// inherited Object.prototype name must not resolve to a handler, and a handler that
// throws synchronously must not escape onto the socket's 'message' event.
const EventEmitter = require('events');
const sinon = require('sinon');
const { expect, buildMesh } = require('../oracle_batch_signer.test.js');
const { getLogger } = require('../../../../src/observability');

const INHERITED_TYPES = ['constructor', 'toString', '__proto__', 'hasOwnProperty', 'valueOf',
    'isPrototypeOf', 'propertyIsEnumerable', 'toLocaleString'];
const HONEST = [
    ['XPRICEB_SIGN_REQ', 'handleSignReq'],
    ['XPRICEB_SIGN', 'handleSign'],
    ['XPRICEB_FILL_REQ', 'handleFillReq'],
    ['XPRICEB_FILL', 'handleFill']
];

let mesh;

function signerOfMesh() {
    mesh = buildMesh(4);
    return mesh.nodes[0].signer;
}

function registerHostileTypes() {
    it('drops every inherited Object.prototype type without throwing', function () {
        let signer = signerOfMesh();
        let logged = sinon.stub(getLogger(), 'error');
        for (let type of INHERITED_TYPES) {
            expect(() => signer.handleMessage({ type, data: { x: 1 } }), type).to.not.throw();
        }
        expect(logged.called, 'an inherited type is no handler, so nothing runs to fault').to.equal(false);
    });

    it('keeps later message listeners running after an inherited type', function () {
        let signer = signerOfMesh();
        let pm = new EventEmitter();
        let seen = 0;
        pm.on('message', (env) => signer.handleMessage(env));
        pm.on('message', () => { seen += 1; });
        for (let type of INHERITED_TYPES) {
            expect(() => pm.emit('message', { type, data: { x: 1 } }), type).to.not.throw();
        }
        expect(seen).to.equal(INHERITED_TYPES.length);
    });
}

function registerHandlerFaults() {
    it('contains a handler that throws synchronously', function () {
        let signer = signerOfMesh();
        let thrower = sinon.stub().throws(new Error('sync handler fault'));
        let logged = sinon.stub(getLogger(), 'error');
        signer.handleSign = thrower;
        expect(() => signer.handleMessage({ type: 'XPRICEB_SIGN', data: { x: 1 } })).to.not.throw();
        expect(thrower.calledOnce).to.equal(true);
        expect(String(logged.firstCall && logged.firstCall.args[0])).to.contain('sync handler fault');
    });

    it('contains a handler that returns no promise', function () {
        let signer = signerOfMesh();
        signer.handleFill = sinon.stub().returns(undefined);
        expect(() => signer.handleMessage({ type: 'XPRICEB_FILL', data: { x: 1 } })).to.not.throw();
    });
}

function registerHonestPath() {
    it('routes each honest XPRICEB type to its own handler', async function () {
        let signer = signerOfMesh();
        let stubs = {};
        for (let [, method] of HONEST) {
            stubs[method] = sinon.stub().resolves();
            signer[method] = stubs[method];
        }
        for (let [type, method] of HONEST) {
            let env = { type, data: { first_round: 1 } };
            signer.handleMessage(env);
            expect(stubs[method].calledOnceWithExactly(env), type).to.equal(true);
        }
        await new Promise(resolve => setImmediate(resolve));
        for (let [, method] of HONEST) expect(stubs[method].callCount, method).to.equal(1);
    });

    it('still ignores an envelope with no data', function () {
        let signer = signerOfMesh();
        let stub = sinon.stub().resolves();
        signer.handleSignReq = stub;
        signer.handleMessage({ type: 'XPRICEB_SIGN_REQ' });
        expect(stub.called).to.equal(false);
    });
}

describe('OracleBatchSigner message dispatch', function () {
    afterEach(function () {
        if (mesh) mesh.stop();
        mesh = null;
        sinon.restore();
    });

    registerHostileTypes();
    registerHandlerFaults();
    registerHonestPath();
});
