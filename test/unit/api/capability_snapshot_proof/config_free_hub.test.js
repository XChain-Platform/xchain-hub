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

'use strict';

// Pin the proof route's accepted names: every canonical capability without
// HUB_CAPABILITY_CONFIG, and exactly the file's names on a hub whose file loads (the
// loader requires the whole canonical set), refusing anything else before any work.

const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const express = require('express');
const sinon = require('sinon');
const { expect } = require('chai');

const XChainHub = require('../../../../src/XChainHub.js');
const coins = require('../../../../src/coins');
const { mountSnapshotRoutes } = require('../../../../src/api/rest/hub_db_snapshot.js');

const CREDENTIAL = 'snapshot-reader';
const PUBKEY = 'a'.repeat(64);
const CHECKPOINT_BLOCK = 94;
const CANONICAL = Object.keys(coins.getCoinConfig('BTC', 'regtest').STAKING.CAPABILITIES);

function request(server, path) {
    return new Promise((resolve, reject) => {
        const req = http.request({
            host: '127.0.0.1', port: server.address().port, method: 'GET', path,
            headers: { 'x-api-key': CREDENTIAL }
        }, res => {
            let text = '';
            res.on('data', chunk => { text += chunk; });
            res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(text) }));
        });
        req.on('error', reject);
        req.end();
    });
}

function proofPath(capability) {
    return '/hub-db/snapshot/capability_snapshot_proof?snapshot_block=100&capability=' +
        capability + '&pubkeys=' + PUBKEY;
}

let server;
let db;
let axios;

function wireHub(hub) {
    db = {
        getSnapshotCheckpoint: sinon.stub().resolves({
            chain: 'BTC', network: 'regtest', block_index: CHECKPOINT_BLOCK,
            block_hash: 'c'.repeat(64), state_root: 'd'.repeat(64), state_root_version: 2,
            validator_signatures: '[]',
        }),
        findCapabilitySnapshotsBySnapshotBlockAndCapability: sinon.stub().resolves([]),
    };
    axios = { post: sinon.stub().resolves({ data: { result: { root: 'd'.repeat(64), leaves: [] } } }) };
    hub.db = db;
    hub.network = 'regtest';
    hub.resolveIndexerUrl = sinon.stub().resolves('http://btc-indexer.test');
    hub.btcIndexerHeaders = sinon.stub().returns({ 'Content-Type': 'application/json' });
    return hub;
}

function mount(hub, done) {
    const app = express();
    mountSnapshotRoutes(app, {
        hub, axios, p2pConfig: hub.p2pConfig,
        HUB_NETWORK: 'regtest', HUB_API_KEY: CREDENTIAL,
        HUB_API_KEY_PREVIOUS: '', HUB_FEED_API_KEY: '',
        logger: { error: sinon.stub() },
        bigIntReplacer: (key, value) => value,
    });
    server = app.listen(0, '127.0.0.1', done);
}

async function expectProved(capability) {
    const response = await request(server, proofPath(capability));
    expect(response.status, capability).to.equal(200);
    expect(response.body.capability).to.equal(capability);
    expect(axios.post.lastCall.args[1].params).to.deep.equal({
        capability, block_index: CHECKPOINT_BLOCK, pubkeys: [PUBKEY]
    });
}

async function expectRefusedBeforeWork(capability) {
    db.getSnapshotCheckpoint.resetHistory();
    db.findCapabilitySnapshotsBySnapshotBlockAndCapability.resetHistory();
    axios.post.resetHistory();
    const response = await request(server, proofPath(capability));
    expect(response.status, capability).to.equal(400);
    expect(response.body).to.deep.equal({ error: 'BAD_PARAMS' });
    expect(db.getSnapshotCheckpoint.called).to.equal(false);
    expect(db.findCapabilitySnapshotsBySnapshotBlockAndCapability.called).to.equal(false);
    expect(axios.post.called).to.equal(false);
}

describe('GET /hub-db/snapshot/capability_snapshot_proof on a hub with no capability config', function () {
    beforeEach(function (done) { mount(wireHub({ p2pConfig: {} }), done); });
    afterEach(done => server.close(done));

    it('proves every canonical capability', async function () {
        expect(CANONICAL).to.include.members(['cross_chain', 'price', 'attestation', 'oracle_publish']);
        for (const capability of CANONICAL) await expectProved(capability);
    });

    it('refuses a capability outside the canonical set before any storage or RPC work', async function () {
        for (const capability of ['not_a_capability', 'archive_publish', 'constructor', '__proto__', 'PRICE'])
            await expectRefusedBeforeWork(capability);
    });
});

describe('GET /hub-db/snapshot/capability_snapshot_proof on a hub with a loaded capability file', function () {
    let dir;

    function loadedHub(extra) {
        const caps = {};
        for (const [name, entry] of Object.entries(coins.getCoinConfig('BTC', 'regtest').STAKING.CAPABILITIES))
            caps[name] = { MIN_STAKE: entry.MIN_STAKE };
        Object.assign(caps, extra);
        const file = path.join(dir, 'capabilities.json');
        fs.writeFileSync(file, JSON.stringify({ CAPABILITIES: caps }));
        const hub = new XChainHub(null, null, null, null, null, { HUB_NETWORK: 'regtest' });
        hub.loadCapabilityConfigFile(file);
        return wireHub(hub);
    }

    beforeEach(function () { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cap-proof-file-')); });
    afterEach(function (done) {
        fs.rmSync(dir, { recursive: true, force: true });
        server.close(done);
    });

    it('accepts exactly the names its file lists, which include the whole canonical set', async function () {
        const hub = loadedHub({ operator_extra: { MIN_STAKE: '1.00000000' } });
        await new Promise(resolve => mount(hub, resolve));
        expect(Object.keys(hub.p2pConfig.CAPABILITIES)).to.include.members(CANONICAL);
        for (const capability of CANONICAL.concat('operator_extra')) await expectProved(capability);
        await expectRefusedBeforeWork('not_a_capability');
    });
});
