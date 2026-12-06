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

const crypto = require('crypto');
const sinon = require('sinon');
const { expect } = require('chai');

const AttestationRelay = require('../../../../src/attestation/relay.js');

const REQ_ID = 'd'.repeat(64);
const sha256 = value => crypto.createHash('sha256').update(String(value), 'utf8').digest('hex');

function relayWithOrigin() {
    const relay = new AttestationRelay({
        db: { doQuery: sinon.stub().resolves([]) },
        network: 'regtest',
        p2pConfig: {},
        hubDbBroadcaster: null,
        capabilitySnapshot: null,
        getPeerManager: () => ({}),
        getIdentity: () => ({ getPubkeyHex: () => 'a'.repeat(64), sign: () => '1'.repeat(128) }),
        resolveBtcLatestBlock: sinon.stub().resolves(1000),
        resolveIndexerUrl: sinon.stub().resolves('http://127.0.0.1:1/')
    });
    for (const coin of Object.keys(relay.indexers)) relay.indexers[coin].url = 'http://127.0.0.1:1/';
    relay.indexerCall = async (coin) => coin === 'LTC'
        ? { latest_block_index: 3160099, requests: [{
            action_index: 4242, request_id: REQ_ID, contract_index: 5, provider_id: 'http_get',
            payload: 'https://example.com/score', callback_method: 'onResult', callback_params_json: '[]',
            redundancy: 3, deadline_block: 3160010, block_index: 3160000, origin_chain: 'LTC',
            origin_action_index: null, request_status: 'pending'
        }] }
        : { latest_block_index: 1000, requests: [] };
    relay.consensus.propose = sinon.stub().resolves();
    return relay;
}

function requestRow(overrides) {
    return Object.assign({
        round_id: sha256('ATTESTRELAYROUND|request|' + REQ_ID), request_id: REQ_ID, phase: 'request',
        snapshot_block: 1000, network: 'regtest', origin_chain: 'LTC', origin_action_index: 4242,
        provider_id: 'http_get', request_payload: 'https://example.com/score', redundancy: 3,
        deadline_blocks: 10
    }, overrides);
}

describe('AttestationRelay follower signed field shape', function () {
    let envSnapshot;
    beforeEach(function () {
        envSnapshot = { ...process.env };
        delete process.env.ATTEST_RELAY_ENABLED;
        delete process.env.ATTEST_RELAY_QUEUE_PATH;
    });
    afterEach(function () {
        for (const key of Object.keys(process.env)) if (!(key in envSnapshot)) delete process.env[key];
        Object.assign(process.env, envSnapshot);
        sinon.restore();
    });

    it('co-signs the honest scalar request leg read back from its own origin indexer', async function () {
        expect(await relayWithOrigin().validateProposedMatch(requestRow())).to.equal(true);
    });

    it('refuses request fields wrapped in arrays that stringify to the signed bytes', async function () {
        for (const field of ['provider_id', 'request_payload', 'round_id', 'origin_chain']) {
            const relay = relayWithOrigin();
            const honest = requestRow();
            const wrapped = Object.assign({}, honest, { [field]: [honest[field]] });
            expect(relay.canonicalMatch(wrapped, 0), field).to.equal(relay.canonicalMatch(honest, 0));
            expect(await relay.validateProposedMatch(wrapped), field).to.equal(false);
        }
    });
});
