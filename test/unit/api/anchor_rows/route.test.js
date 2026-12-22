'use strict';

// Copyright (c) 2025-2026 Dankest, LLC
// SPDX-License-Identifier: AGPL-3.0-or-later

const crypto = require('crypto');
const { expect } = require('chai');
const { mountAnchorRowsRoutes, proofFromRows } = require('../../../../src/api/rest/anchor_rows.js');

function response() {
    return {
        statusCode: 200, headers: {},
        set(name, value) { this.headers[name] = value; return this; },
        status(code) { this.statusCode = code; return this; },
        json(body) { this.body = body; return this; }
    };
}

function batch(root, count) {
    return {
        network: 'regtest', row_root: root, author: 'a'.repeat(64), batch_seq: 9,
        row_count: count, match_count: count, status: 'anchored',
        anchor_txid: 'b'.repeat(64), doge_block: 100
    };
}

function mounted(db) {
    const routes = {};
    const app = { get(path, handler) { routes[path] = handler; } };
    mountAnchorRowsRoutes(app, { hub: { db }, logger: { error() {} } });
    return routes;
}

function sha256(bytes) {
    return crypto.createHash('sha256').update(bytes).digest();
}

function storedRow(index) {
    const rowJson = JSON.stringify({ match_id: 'match-' + index });
    const joined = Buffer.from(['XCAROW', '1', 'matches', rowJson].join('\0'));
    return {
        kind: 'matches', row_key: JSON.stringify(['match-' + index]), leaf_index: index,
        leaf_hash: sha256(Buffer.concat([Buffer.from([0]), joined])).toString('hex'), row_json: rowJson
    };
}

describe('ANCHOR row REST API', function () {
    for (const count of [10, 1000]) {
        it('keeps database reads flat for ' + count + ' rows', async function () {
            let reads = 0;
            const rows = Array.from({ length: count }, (_, index) => storedRow(index));
            const root = 'c'.repeat(64);
            const routes = mounted({
                async getAnchorRootBatch() { reads++; return [batch(root, count)]; },
                async findAnchorRootRows() { reads++; return rows; }
            });
            const res = response();
            await routes['/anchor/rows/:network/:rowRoot']({
                params: { network: 'regtest', rowRoot: root },
                query: { limit: String(count) }
            }, res);
            expect(res.statusCode).to.equal(200);
            expect(res.body.rows).to.have.length(count);
            expect(reads).to.equal(2);
        });
    }

    it('builds a proof from one bulk row read and preserves the exact row string', async function () {
        let reads = 0;
        const rows = [storedRow(0), storedRow(1), storedRow(2)];
        const proof = proofFromRows(rows, rows.length, 1);
        expect(proof).to.deep.equal({
            root: '3d5c4fe769d2f1e94e9da9d8edb250e2144b0bb4c669afdbb6fbb632b2366f41',
            siblings: [
                'e2a6a340404efb6ba488557fae9f797a600f3656cd81d4e125f53d6d9ad84ad6',
                '503b4268496afca12cf37208022725b1250dd2c8e92bc95512469bafa914be59'
            ]
        });
        const routes = mounted({
            async getAnchorRootBatch() { reads++; return [batch(proof.root, rows.length)]; },
            async findAnchorRootProofRows() { reads++; return rows; }
        });
        const res = response();
        await routes['/anchor/rows/:network/:rowRoot/proof/:leafIndex']({
            params: { network: 'regtest', rowRoot: proof.root, leafIndex: '1' }, query: {}
        }, res);
        expect(res.statusCode).to.equal(200);
        expect(res.body.row_json).to.equal(rows[1].row_json);
        expect(res.body.siblings).to.deep.equal(proof.siblings);
        expect(reads).to.equal(2);
    });

    it('refuses a proof when stored leaf bytes do not match their hash', function () {
        const rows = [storedRow(0)];
        rows[0].row_json = '{"match_id":"tampered"}';
        expect(() => proofFromRows(rows, 1, 0)).to.throw('stored leaf hash mismatch');
    });
});
