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

// The optional-table contract end to end over a real socket: the production indexer
// mirror names the root tables on its subscribe URL, this broadcaster answers with
// optional_tables in the ready frame, the mirror pages both root routes, and a live
// anchored batch reaches it. A raw subscriber that names nothing is sent none of it.

const sinon = require('sinon');
const { expect } = require('chai');
const proxyquire = require('proxyquire');
const http = require('node:http');
const path = require('node:path');
const ws = require('ws');
const { HUB_SCHEMA_VERSION } = require('../../../../src/hub_schema_version.js');
const { siblingCheckout } = require('../../../helpers/sibling_checkout.js');

const INDEXER_ROOTS = process.env.XCHAIN_INDEXER_DIR
    ? [process.env.XCHAIN_INDEXER_DIR]
    : [path.resolve(__dirname, '../../../../../xchain-indexer'),
        path.resolve(__dirname, '../../../../../../../../xchain-indexer')];
const INDEXER_SYNC_PATH = INDEXER_ROOTS
    .map(root => path.join(root, 'src', 'hub', 'hub_db_sync.js'))
    .find(candidate => siblingCheckout(__dirname, candidate).usable);
let indexerLoadError = null;
const HubDbSync = (() => {
    if (!INDEXER_SYNC_PATH) return null;
    try { return require(INDEXER_SYNC_PATH); } catch (err) { indexerLoadError = err; return null; }
})();
const WebSocketServer = ws.WebSocketServer || ws.Server;
const HubDbBroadcaster = proxyquire('../../../../src/peers/hub_db_broadcaster.js', { ws: { OPEN: 1 } });

const ROOT = 'ef'.repeat(32);
const MARK = 1700000600;
const BATCH = { id: 3, network: 'regtest', row_root: ROOT, author: 'a'.repeat(64), batch_seq: 2, row_count: 1,
    match_count: 1, body_json: '{"matches":[{"match_id":"m-0"}]}', status: 'anchored',
    anchor_txid: 'b'.repeat(64), doge_block: 77 };
const LEAF = { id: 5, network: 'regtest', row_root: ROOT, leaf_index: 0, kind: 'matches', row_key: 'm-0',
    row_json: '{"match_id":"m-0"}', leaf_hash: 'c'.repeat(64) };

function requireIndexer(context) {
    if (HubDbSync) return;
    if (process.env.XCHAIN_REQUIRE_SIBLINGS === '1')
        throw new Error('XCHAIN_REQUIRE_SIBLINGS=1 but the indexer mirror is unavailable' +
            (indexerLoadError ? ': ' + indexerLoadError.message : ''));
    context.skip();
}

async function waitUntil(predicate, timeoutMs, what) {
    const deadline = Date.now() + timeoutMs;
    while (!predicate()) {
        if (Date.now() >= deadline) throw new Error('timed out waiting for ' + what);
        await new Promise(resolve => setTimeout(resolve, 20));
    }
}

function hubFixture() {
    const db = {
        getHubInstanceId: sinon.stub().resolves('de305d54-75b4-431b-adb2-eb6b9e546014'),
        getAnchorRootBatchesMaxAnchoredId: sinon.stub().resolves([{ max_id: BATCH.id }]),
        getAnchorRootRowsMaxAnchoredId: sinon.stub().resolves([{ max_id: LEAF.id }])
    };
    return { broadcaster: new HubDbBroadcaster({}, db), requests: [], subscribeUrls: [] };
}

function servePage(fixture, req, res) {
    const url = new URL(req.url, 'http://127.0.0.1');
    const table = url.pathname.replace('/hub-db/snapshot/', '');
    fixture.requests.push(table);
    const since = Number(url.searchParams.get('since_id') || 0);
    const held = { anchor_root_batches: [BATCH], anchor_root_rows: [LEAF] }[table] || [];
    const rows = held.filter(row => row.id > since);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ table, rows, count: rows.length, watermark: MARK, heights: {},
        schema_version: HUB_SCHEMA_VERSION }));
}

async function openHub(fixture) {
    fixture.http = http.createServer((req, res) => servePage(fixture, req, res));
    fixture.wss = new WebSocketServer({ server: fixture.http, path: '/hub-db/subscribe' });
    fixture.wss.on('connection', (conn, req) => {
        fixture.subscribeUrls.push(req.url);
        fixture.broadcaster.addSubscriber(conn, req);
    });
    await new Promise(resolve => fixture.http.listen(0, '127.0.0.1', resolve));
    return fixture.http.address().port;
}

function mirrorClient(port) {
    const applied = [];
    const doQuery = sinon.stub().callsFake(async sql =>
        /^SHOW COLUMNS FROM [a-z_]+ WHERE Field = 'id'$/.test(sql) ? [{ Field: 'id', Extra: 'auto_increment' }] : []);
    const sync = new HubDbSync({ doQuery }, { hubUrl: 'http://127.0.0.1:' + port, network: 'regtest' });
    sinon.stub(sync, 'localColumns').resolves(new Set(Object.keys(BATCH).concat(Object.keys(LEAF))));
    sinon.stub(sync, 'mirrorNetworkScope').resolves(null);
    sinon.stub(sync, 'applyRow').callsFake(async (table, row) => { applied.push([table, row.id]); });
    const production = sync.bootstrapTable.bind(sync);
    sinon.stub(sync, 'bootstrapTable').callsFake(async table => {
        if (table.startsWith('anchor_root_')) return production(table);
        if (sync._repageOwed instanceof Map) sync._repageOwed.delete(table);
        return MARK;
    });
    return { sync, applied };
}

async function closeAll(fixture, sync) {
    if (sync) sync.stop();
    fixture.broadcaster.stop();
    if (fixture.wss) fixture.wss.close();
    if (fixture.http) await new Promise(resolve => fixture.http.close(resolve));
}

describe('hub DB optional mirror tables over a real socket', function () {
    afterEach(() => sinon.restore());

    it('the production mirror asks for, drains and streams the root tables at schema 11', async function () {
        this.timeout(15000);
        requireIndexer(this);
        const fixture = hubFixture();
        let client = null;
        try {
            const port = await openHub(fixture);
            client = mirrorClient(port);
            await client.sync.start();
            await waitUntil(() => client.sync._bootstrapDrained === true, 10000, 'the mirror to certify');
            expect(fixture.subscribeUrls[0]).to.equal('/hub-db/subscribe?optional=anchor_root_batches,anchor_root_rows');
            expect(fixture.requests).to.include.members(['anchor_root_batches', 'anchor_root_rows']);
            expect(client.applied).to.deep.equal([['anchor_root_batches', 3], ['anchor_root_rows', 5]]);
            expect(HUB_SCHEMA_VERSION).to.equal(11);

            fixture.broadcaster.broadcastRow({ table: 'anchor_root_batches', row: Object.assign({}, BATCH, { id: 9 }) });
            await waitUntil(() => client.applied.length === 3, 5000, 'the live batch row');
            expect(client.applied[2]).to.deep.equal(['anchor_root_batches', 9]);
        } finally {
            await closeAll(fixture, client && client.sync);
        }
    });

    it('a subscriber that names no optional table is sent no root row', async function () {
        this.timeout(10000);
        const fixture = hubFixture();
        let raw = null;
        try {
            const port = await openHub(fixture);
            const frames = [];
            raw = new ws('ws://127.0.0.1:' + port + '/hub-db/subscribe');
            raw.on('message', data => frames.push(JSON.parse(data.toString())));
            await waitUntil(() => frames.length === 1, 5000, 'the ready frame');
            fixture.broadcaster.broadcastRow({ table: 'anchor_root_batches', row: BATCH });
            fixture.broadcaster.broadcastRow({ table: 'state_checkpoints', row: { id: 1 } });
            await waitUntil(() => frames.length === 2, 5000, 'the state_checkpoints row');
            expect(frames[0]).to.not.have.property('optional_tables');
            expect(frames[0].max_ids).to.not.have.any.keys('anchor_root_batches', 'anchor_root_rows');
            expect(frames.map(f => f.table)).to.deep.equal([undefined, 'state_checkpoints']);
        } finally {
            if (raw) raw.close();
            await closeAll(fixture, null);
        }
    });
});
