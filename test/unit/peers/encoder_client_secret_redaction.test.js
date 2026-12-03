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

const util = require('node:util');
const sinon = require('sinon');
const { expect } = require('chai');
const proxyquire = require('proxyquire');

describe('EncoderClient transport error redaction', function () {
    it('removes the API key while preserving the same classified error', async function () {
        const key = 'encoder-secret-canary';
        const config = { headers: { 'Content-Type': 'application/json', 'X-Api-Key': key } };
        const error = Object.assign(new Error('Request failed with status code 429'), {
            code: 'ECONNREFUSED', config, request: { socket: true },
            response: { status: 429, data: { error: { code: -32029, message: 'Too many requests' } },
                config, request: { socket: true } }
        });
        const axios = { post: sinon.stub().rejects(error) };
        const EncoderClient = proxyquire('../../../src/peers/encoder_client.js', { axios });
        let caught;
        try { await new EncoderClient('http://encoder/rpc', key).call('create_tx', {}); }
        catch (err) { caught = err; }
        expect(caught).to.equal(error);
        expect(caught.response.status).to.equal(429);
        expect(caught.response.data.error.code).to.equal(-32029);
        expect(caught.rpcMethod).to.equal('create_tx');
        expect(util.inspect(caught, { depth: 6 })).to.not.contain(key);
        expect(util.format('encoder failure:', caught)).to.not.contain(key);
        expect(JSON.stringify(caught)).to.not.contain(key);
    });
});
