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

// The many-block proof route, mounted as api.js mounts it: one checkpoint read, one
// budget slot and one BTC indexer call whatever the block count.

const http = require('http');
const express = require('express');
const sinon = require('sinon');
const { expect } = require('chai');

const { mountSnapshotRoutes } = require('../../../../src/api/rest/hub_db_snapshot.js');
const { snapshotCheckpointBlock } = require('../../../../src/consensus/snapshot_checkpoint/canonical.js');

const CREDENTIAL = 'snapshot-reader';
const CAPABILITY = 'oracle_publish';
const PUBKEY_A = 'a'.repeat(64);
const PUBKEY_B = 'b'.repeat(64);
const BASE = 100;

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

function blocks(count) {
    return Array.from({ length: count }, (_, i) => BASE + i);
}

function height(block) {
    return snapshotCheckpointBlock(block, 'regtest');
}

function checkpointAt(blockIndex) {
    return {
        chain: 'BTC', network: 'regtest', block_index: blockIndex,
        block_hash: 'c'.repeat(64), state_root: String(blockIndex).padStart(64, '0'),
        state_root_version: 2, validator_signatures: '[{"pubkey":"signed"}]',
    };
}

function answerFor(heights) {
    return {
        chain: 'BTC', network: 'regtest', capability: CAPABILITY,
        groups: [{ members: [{ pubkey: PUBKEY_A }], total: '9', total_proof: { siblings: [] } }],
        blocks: heights.map(h => ({ block_index: h, sub_roots: { stakes_root: 'e'.repeat(64) }, group: 0 })),
    };
}

function batchPath(list, pubkeys = [PUBKEY_A, PUBKEY_B], capability = CAPABILITY) {
    return '/hub-db/snapshot/capability_snapshot_proofs?capability=' + capability +
        '&snapshot_blocks=' + list.join(',') + (pubkeys ? '&pubkeys=' + pubkeys.join(',') : '');
}

let server;
let db;
let axios;

function bootRoute(done) {
    db = {
        listSnapshotCheckpointsAt: sinon.stub().callsFake(async (chain, network, heights) =>
            heights.map(checkpointAt)),
        getSnapshotCheckpoint: sinon.stub().resolves(null),
        countCapabilitySnapshotChainIdStamps: sinon.stub().resolves([]),
    };
    axios = { post: sinon.stub().callsFake(async (url, body) => ({
        data: { result: answerFor(body.params.block_indexes) }
    })) };
    const hub = {
        db, network: 'regtest',
        p2pConfig: { CAPABILITIES: { [CAPABILITY]: { MIN_STAKE: '1' } } },
        resolveIndexerUrl: sinon.stub().resolves('http://btc-indexer.test'),
        btcIndexerHeaders: sinon.stub().returns({ 'Content-Type': 'application/json' }),
    };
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

function closeRoute(done) {
    server.close(done);
}

async function readsFlatInBlockCount() {
    const counts = [];
    for (const count of [2, 16]) {
        db.listSnapshotCheckpointsAt.resetHistory();
        axios.post.resetHistory();
        const response = await request(server, batchPath(blocks(count)));
        expect(response.status).to.equal(200);
        expect(response.body.items).to.have.length(count);
        counts.push([db.listSnapshotCheckpointsAt.callCount, axios.post.callCount]);
    }
    expect(counts).to.deep.equal([[1, 1], [1, 1]]);
    expect(db.getSnapshotCheckpoint.called).to.equal(false);
}

async function answersEachBlockAsTheSingleRouteWould() {
    const list = blocks(4);
    db.listSnapshotCheckpointsAt.callsFake(async (chain, network, heights) =>
        heights.filter(h => h !== height(list[1])).map(checkpointAt));
    axios.post.callsFake(async (url, body) => {
        const answer = answerFor(body.params.block_indexes);
        answer.blocks[1] = { block_index: height(list[2]), error: 'DEFERRED' };
        answer.blocks[2] = { block_index: height(list[3]), sub_roots: {}, group: null };
        return { data: { result: answer } };
    });
    const response = await request(server, batchPath(list));
    expect(response.status).to.equal(200);
    expect(axios.post.firstCall.args[1]).to.deep.equal({
        jsonrpc: '2.0', method: 'getcapabilitystakeproofs', id: 1,
        params: { capability: CAPABILITY, block_indexes: [height(list[0]), height(list[2]), height(list[3])],
            pubkeys: [PUBKEY_A, PUBKEY_B] },
    });
    expect(response.body.items).to.deep.equal([
        { snapshot_block: list[0], checkpoint: checkpointAt(height(list[0])),
            block_index: height(list[0]), sub_roots: { stakes_root: 'e'.repeat(64) }, group: 0 },
        { snapshot_block: list[1], error: 'SNAPSHOT_NOT_YET_CHECKPOINTED' },
        { snapshot_block: list[2], error: 'DEFERRED' },
        { snapshot_block: list[3], error: 'PROOF_UNAVAILABLE' },
    ]);
    expect(response.body.groups).to.have.length(1);
}

async function skipsTheIndexerWhenNothingIsCheckpointed() {
    db.listSnapshotCheckpointsAt.resolves([]);
    const response = await request(server, batchPath(blocks(3)));
    expect(response.status).to.equal(200);
    expect(response.body.items.map(item => item.error)).to.deep.equal(
        ['SNAPSHOT_NOT_YET_CHECKPOINTED', 'SNAPSHOT_NOT_YET_CHECKPOINTED', 'SNAPSHOT_NOT_YET_CHECKPOINTED']);
    expect(axios.post.called).to.equal(false);
}

async function answers501ForAnIndexerWithoutTheMethod() {
    axios.post.resolves({ data: { error: { code: -32601, message: 'Method not found' } } });
    const response = await request(server, batchPath(blocks(2)));
    expect(response.status).to.equal(501);
    expect(response.body).to.deep.equal({ error: 'BATCH_PROOF_UNSUPPORTED' });
    for (const answer of [{ data: { result: { error: 'BAD_PARAMS' } } }, { data: { result: null } }]) {
        axios.post.resolves(answer);
        const unavailable = await request(server, batchPath(blocks(2)));
        expect(unavailable.status).to.equal(503);
        expect(unavailable.body).to.deep.equal({ error: 'PROOF_UNAVAILABLE' });
    }
}

async function refusesShapesTheMirrorNeverSends() {
    const bad = [
        batchPath(blocks(33)),
        batchPath([BASE, BASE]),
        batchPath([BASE, -1]),
        batchPath([]),
        batchPath(blocks(2), null),
        batchPath(blocks(2), ['zz']),
        batchPath(blocks(2), undefined, 'not_a_capability'),
    ];
    for (const path of bad) {
        const response = await request(server, path);
        expect(response.status, path).to.equal(400);
        expect(response.body).to.deep.equal({ error: 'BAD_PARAMS' });
    }
    expect(db.listSnapshotCheckpointsAt.called).to.equal(false);
    expect(axios.post.called).to.equal(false);
}

describe('GET /hub-db/snapshot/capability_snapshot_proofs', function () {
    beforeEach(bootRoute);
    afterEach(closeRoute);
    it('reads one checkpoint page and calls the indexer once at 2 and 16 blocks', readsFlatInBlockCount);
    it('answers each block with the single route\'s checkpoint or error', answersEachBlockAsTheSingleRouteWould);
    it('asks the indexer nothing when no block is checkpointed', skipsTheIndexerWhenNothingIsCheckpointed);
    it('answers 501 for an indexer without the method and 503 for an unusable answer',
        answers501ForAnIndexerWithoutTheMethod);
    it('refuses every request shape the mirror never sends, before any read', refusesShapesTheMirrorNeverSends);
});
