'use strict';

// Copyright (c) 2025-2026 Dankest, LLC
// Based on XChain Platform by Dankest, LLC - https://dankest.llc
//
// SPDX-License-Identifier: AGPL-3.0-or-later

// The feed route a hub that missed a finalize broadcast asks for the snapshot checkpoints
// it lacks: the stored rows for the snapshot blocks named, in one read.

const http = require('http');
const express = require('express');
const { expect } = require('chai');
const { mountSnapshotRoutes } = require('../../../../../src/api/rest/hub_db_snapshot.js');
const SNAPSHOT_DB_METHODS = require('../../../../../src/db/snapshots/snapshot_checkpoints.js');

const CREDENTIAL = 'feed-reader';
const ROUTE = '/hub-db/snapshot/snapshot_checkpoints';
const hex = digit => String(digit).repeat(64);
const signature = digit => ({ pubkey: hex(digit), sig: String(digit).repeat(128) });

// The real snapshot checkpoint methods over rows held in memory, counting every query.
function countingDb(blockIndexes) {
    const rows = blockIndexes.map(blockIndex => ({
        id: blockIndex, chain: 'BTC', network: 'regtest', block_index: blockIndex,
        block_hash: hex('a'), state_root: hex('b'), state_root_version: 1,
        validator_signatures: JSON.stringify([signature(1), signature(2)]),
        created_at: 'not served', invalidated_at: null,
    }));
    const db = Object.assign({ queries: [] }, SNAPSHOT_DB_METHODS);
    db.doQuery = async (sql, params) => {
        db.queries.push(sql);
        const wanted = new Set(params.slice(2).map(Number));
        return rows.filter(row => row.chain === params[0] && row.network === params[1] &&
            wanted.has(row.block_index))
            .map(row => Object.fromEntries(Object.entries(row)
                .filter(([column]) => !['id', 'created_at', 'invalidated_at'].includes(column))));
    };
    return db;
}

function request(server, path, credential = CREDENTIAL) {
    return new Promise((resolve, reject) => {
        const headers = credential === null ? {} : { 'x-api-key': credential };
        const req = http.request({
            host: '127.0.0.1', port: server.address().port, method: 'GET', path, headers,
        }, res => {
            let text = '';
            res.on('data', chunk => { text += chunk; });
            res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(text) }));
        });
        req.on('error', reject);
        req.end();
    });
}

async function boot(db) {
    const app = express();
    mountSnapshotRoutes(app, {
        hub: { db, network: 'regtest' },
        p2pConfig: null,
        HUB_NETWORK: 'regtest', HUB_API_KEY: '', HUB_API_KEY_PREVIOUS: '', HUB_FEED_API_KEY: CREDENTIAL,
        logger: { error() {}, warn() {} },
        bigIntReplacer: (key, value) => value,
    });
    return new Promise(resolve => {
        const server = app.listen(0, '127.0.0.1', () => resolve(server));
    });
}

const close = server => new Promise(resolve => server.close(resolve));
const snapshotList = blocks => ROUTE + '?snapshot_blocks=' + blocks.join(',');

async function servesHeldCheckpoints() {
    const db = countingDb([100, 112]);
    const server = await boot(db);
    try {
        const response = await request(server, snapshotList([118, 106, 112]));
        expect(response.status).to.equal(200);
        expect(response.body.checkpoints).to.deep.equal([100, 112].map(blockIndex => ({
            snapshot_block: blockIndex + 6,
            cp: {
                chain: 'BTC', network: 'regtest', block_index: blockIndex,
                block_hash: hex('a'), state_root: hex('b'), state_root_version: 1,
            },
            signatures: [signature(1), signature(2)],
        })));
    } finally {
        await close(server);
    }
}

async function readsStorageOnce() {
    const blocks = Array.from({ length: 25 }, (_, index) => 106 + index * 6);
    const counts = [];
    for (const asked of [blocks.slice(0, 1), blocks]) {
        const db = countingDb(asked.map(snapshotBlock => snapshotBlock - 6));
        const server = await boot(db);
        try {
            const response = await request(server, snapshotList(asked));
            expect(response.status).to.equal(200);
            expect(response.body.checkpoints).to.have.length(asked.length);
            counts.push(db.queries.length);
        } finally {
            await close(server);
        }
    }
    expect(counts).to.deep.equal([1, 1]);
}

async function refusesBadBlockLists() {
    const db = countingDb([100]);
    const server = await boot(db);
    try {
        const tooMany = Array.from({ length: 26 }, (_, index) => 106 + index);
        for (const path of [ROUTE, snapshotList(['']), snapshotList(['-1']), snapshotList(['1e3']),
            snapshotList(['106', 'x']), snapshotList(tooMany)]) {
            const response = await request(server, path);
            expect(response.status, path).to.equal(400);
            expect(response.body).to.deep.equal({ error: 'BAD_PARAMS' });
        }
        expect(db.queries).to.deep.equal([]);
    } finally {
        await close(server);
    }
}

async function refusesWithoutCredential() {
    const db = countingDb([100]);
    const server = await boot(db);
    try {
        const response = await request(server, snapshotList([106]), null);
        expect(response.status).to.equal(401);
        expect(db.queries).to.deep.equal([]);
    } finally {
        await close(server);
    }
}

describe('GET /hub-db/snapshot/snapshot_checkpoints', function () {
    it('serves the held checkpoints for the named snapshot blocks with their signatures', servesHeldCheckpoints);
    it('reads storage once whether it is asked for one block or twenty-five', readsStorageOnce);
    it('refuses a missing, malformed or oversized block list before any read', refusesBadBlockLists);
    it('refuses a reader without the feed credential', refusesWithoutCredential);
});
