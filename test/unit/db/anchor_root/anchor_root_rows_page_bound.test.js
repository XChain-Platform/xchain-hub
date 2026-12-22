'use strict';

// Copyright (c) 2025-2026 Dankest, LLC
// SPDX-License-Identifier: AGPL-3.0-or-later

// The anchor_root_rows snapshot page is bounded by leaf bytes. A page stops adding leaves
// once their row JSON passes the budget, always serves its first leaf so the cursor moves,
// and says capped so a mirror keeps paging instead of reading the short page as drained.

const { expect } = require('chai');
const snapshot = require('../../../../src/api/rest/anchor_root_snapshot.js');
const { ARCHIVE_MAX_JSON_BYTES } = require('../../../../src/anchor/publisher/constants.js');
const { rootStoreDb } = require('./support/root_store_fake.js');

const MiB = 1024 * 1024;
// The page size every mirror consumer asks of this table.
const CONSUMER_PAGE_ROWS = 10000;
// The batch page budget, ten bodies at the builder cap.
const BATCH_PAGE_BYTES = 10 * ARCHIVE_MAX_JSON_BYTES;

function rowJson(bytes) {
    return '{"pad":"' + 'x'.repeat(bytes - 10) + '"}';
}

// One anchored batch per leaf, so each leaf may carry a body-sized row.
function holdLeaves(db, sizes) {
    for (const bytes of sizes) {
        const id = ++db.state.batchId;
        const root = id.toString(16).padStart(64, '0');
        db.state.batches.push({ id, network: 'regtest', row_root: root, author: 'a'.repeat(64), batch_seq: id,
            row_count: 1, match_count: 0, body_json: '{}', status: 'anchored', anchor_txid: 'b'.repeat(64), doge_block: 500 });
        db.state.rows.push({ id: ++db.state.rowId, network: 'regtest', row_root: root, leaf_index: 0,
            kind: 'matches', row_key: '["m' + id + '"]', row_json: rowJson(bytes), leaf_hash: 'c'.repeat(64) });
    }
}

function rowPages(db) {
    let route = null;
    const app = { get(path, handler) { if (path === '/hub-db/snapshot/anchor_root_rows') route = handler; } };
    const pageQuery = req => ({ since: Number(req.query.since_id || 0),
        limit: Math.min(Number(req.query.limit || 10000), 10000) });
    snapshot.mountAnchorRootSnapshots(app, { hub: { db }, logger: { error() {} }, bigIntReplacer: null },
        { admissionHeightsForSnapshot: () => ({}), landedForSnapshot: () => ({}), pageQuery });
    return async (since, limit) => {
        let page = null;
        const res = { type() { return this; }, status() { return this; }, json(b) { page = b; },
            send(text) { page = JSON.parse(text); } };
        await route({ query: { since_id: String(since), limit: String(limit) } }, res);
        return page;
    };
}

const leafBytes = rows => rows.reduce((sum, r) => sum + Buffer.byteLength(r.row_json, 'utf8'), 0);

function registerHostileCases() {
    describe('hostile pages', function () {
        it('stops a page of large leaves at the byte budget and marks it capped', async function () {
            const db = rootStoreDb();
            holdLeaves(db, Array.from({ length: 12 }, () => 15 * MiB));
            const page = await rowPages(db)(0, CONSUMER_PAGE_ROWS);
            expect(page.rows.length).to.be.at.least(1);
            expect(page.rows.length).to.be.below(12);
            expect(leafBytes(page.rows)).to.be.at.most(BATCH_PAGE_BYTES);
            expect(page.count).to.equal(page.rows.length);
            expect(page.capped).to.equal(true);
        });

        it('serves a leaf larger than the whole budget alone and pages on past it', async function () {
            const db = rootStoreDb();
            holdLeaves(db, [BATCH_PAGE_BYTES + 1, 64, 64]);
            const pages = rowPages(db);
            const first = await pages(0, CONSUMER_PAGE_ROWS);
            expect(first.rows.map(r => r.id)).to.deep.equal([1]);
            expect(first.capped).to.equal(true);
            const next = await pages(1, CONSUMER_PAGE_ROWS);
            expect(next.rows.map(r => r.id)).to.deep.equal([2, 3]);
            expect(next.capped).to.equal(false);
        });

        it('budgets no less than the batch page, ten bodies at the builder cap', function () {
            expect(snapshot.ROOT_ROWS_PAGE_MAX_BYTES).to.equal(BATCH_PAGE_BYTES);
        });
    });
}

function registerHonestCases() {
    describe('honest pages', function () {
        it('serves a short page of small leaves whole and uncapped', async function () {
            const db = rootStoreDb();
            holdLeaves(db, Array.from({ length: 25 }, (_, i) => 100 + i));
            const page = await rowPages(db)(0, CONSUMER_PAGE_ROWS);
            expect(page.rows.map(r => r.id)).to.deep.equal(Array.from({ length: 25 }, (_, i) => i + 1));
            expect(page.capped).to.not.equal(true);
        });

        it('serves the leaves of ten batches at the builder cap in one page', async function () {
            const db = rootStoreDb();
            holdLeaves(db, Array.from({ length: 10 }, () => ARCHIVE_MAX_JSON_BYTES));
            const page = await rowPages(db)(0, CONSUMER_PAGE_ROWS);
            expect(page.rows).to.have.lengthOf(10);
            expect(page.capped).to.not.equal(true);
        });

        it('serves an empty uncapped page past the newest anchored leaf', async function () {
            const db = rootStoreDb();
            holdLeaves(db, [64]);
            const page = await rowPages(db)(1, CONSUMER_PAGE_ROWS);
            expect(page.rows).to.deep.equal([]);
            expect(page.capped).to.not.equal(true);
        });
    });
}

describe('anchor_root_rows snapshot page bound', function () {
    this.timeout(120000);
    registerHostileCases();
    registerHonestCases();
});
