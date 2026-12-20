'use strict';

// Copyright (c) 2025-2026 Dankest, LLC
// SPDX-License-Identifier: AGPL-3.0-or-later

// The anchor_root_batches snapshot page is bounded by rows and by body bytes. Mirror
// consumers ask for ten rows and read any shorter page as drained, so ten bodies at the
// builder's own size cap must still fill a page, and only bodies past that cap may end
// one early. An oversized body is served alone so the cursor always advances.

const { expect } = require('chai');
const { mountAnchorRootSnapshots } = require('../../../../src/api/rest/anchor_root_snapshot.js');
const { ARCHIVE_MAX_JSON_BYTES } = require('../../../../src/anchor/publisher/constants.js');
const { rootStoreDb } = require('./support/root_store_fake.js');

const MiB = 1024 * 1024;
// The page size every mirror consumer asks of this table.
const CONSUMER_PAGE_ROWS = 10;

function body(bytes) {
    return '{"pad":"' + 'x'.repeat(bytes - 10) + '"}';
}

function holdAnchored(db, bodies) {
    for (const bodyJson of bodies) {
        const id = ++db.state.batchId;
        db.state.batches.push({ id, network: 'regtest', row_root: id.toString(16).padStart(64, '0'),
            author: 'a'.repeat(64), batch_seq: id, row_count: 1, match_count: 0, body_json: bodyJson,
            status: 'anchored', anchor_txid: 'b'.repeat(64), doge_block: 500 });
    }
}

function batchPages(db) {
    let route = null;
    const app = { get(path, handler) { if (path === '/hub-db/snapshot/anchor_root_batches') route = handler; } };
    const pageQuery = req => ({ since: Number(req.query.since_id || 0),
        limit: Math.min(Number(req.query.limit || 10000), 10000) });
    mountAnchorRootSnapshots(app, { hub: { db }, logger: { error() {} }, bigIntReplacer: null },
        { admissionHeightsForSnapshot: () => ({}), landedForSnapshot: () => ({}), pageQuery });
    return async (since, limit) => {
        let page = null;
        const res = { type() { return this; }, status() { return this; }, json(b) { page = b; },
            send(text) { page = JSON.parse(text); } };
        await route({ query: { since_id: String(since), limit: String(limit) } }, res);
        return page;
    };
}

const bodyBytes = rows => rows.reduce((sum, r) => sum + Buffer.byteLength(r.body_json, 'utf8'), 0);

// Walk the feed the way a mirror does: ask a fixed page, stop on a short page.
async function drainLikeConsumer(page) {
    const seen = [], sizes = [];
    let since = 0;
    for (let n = 0; n < 1000; n++) {
        const p = await page(since, CONSUMER_PAGE_ROWS);
        sizes.push(p.rows.length);
        for (const r of p.rows) { seen.push(r.id); since = r.id; }
        if (p.rows.length < CONSUMER_PAGE_ROWS) break;
    }
    return { seen, sizes };
}

function registerHostileCases() {
    describe('hostile pages', function () {
        it('caps an unbounded ask of large bodies by rows and by body bytes', async function () {
            const db = rootStoreDb();
            const big = body(15 * MiB);
            holdAnchored(db, Array.from({ length: 12 }, () => big));
            const page = await batchPages(db)(0, 10000);
            expect(page.rows.length).to.be.at.most(CONSUMER_PAGE_ROWS);
            expect(bodyBytes(page.rows)).to.be.at.most(CONSUMER_PAGE_ROWS * ARCHIVE_MAX_JSON_BYTES);
            expect(page.rows.length).to.be.at.least(1);
            expect(page.count).to.equal(page.rows.length);
            expect(page.capped).to.equal(true);
            expect(page.rows.map(r => r.id)).to.deep.equal([1, 2, 3, 4, 5]);
        });

        it('caps the rows of an unbounded ask of small bodies at the consumer page size', async function () {
            const db = rootStoreDb();
            holdAnchored(db, Array.from({ length: 12 }, () => body(64)));
            const page = await batchPages(db)(0, 10000);
            expect(page.rows.map(r => r.id)).to.deep.equal([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
            expect(page.capped).to.equal(true);
        });

        it('serves a body larger than the whole budget alone and pages on past it', async function () {
            const db = rootStoreDb();
            holdAnchored(db, [body(CONSUMER_PAGE_ROWS * ARCHIVE_MAX_JSON_BYTES + 1), body(64), body(64)]);
            const pages = batchPages(db);
            const first = await pages(0, CONSUMER_PAGE_ROWS);
            expect(first.rows.map(r => r.id)).to.deep.equal([1]);
            expect(first.capped).to.equal(true);
            const next = await pages(1, CONSUMER_PAGE_ROWS);
            expect(next.rows.map(r => r.id)).to.deep.equal([2, 3]);
            expect(next.capped).to.equal(false);
        });

        it('keeps the id-ordered prefix that fits and never drops the first row', function () {
            const { boundedRootBatchPage } = require('../../../../src/api/rest/anchor_root_snapshot.js');
            const rows = [{ id: 1, body_json: 'x'.repeat(500) }, { id: 2, body_json: 'y' }, { id: 3, body_json: 'z' }];
            expect(boundedRootBatchPage(rows, 100).map(r => r.id)).to.deep.equal([1]);
            expect(boundedRootBatchPage(rows, 501).map(r => r.id)).to.deep.equal([1, 2]);
            expect(boundedRootBatchPage(rows, 502).map(r => r.id)).to.deep.equal([1, 2, 3]);
            expect(boundedRootBatchPage([], 1)).to.deep.equal([]);
        });

        it('budgets at least a full consumer page of bodies at the builder cap', function () {
            const bound = require('../../../../src/api/rest/anchor_root_snapshot.js');
            expect(bound.ROOT_BATCH_PAGE_MAX_ROWS).to.equal(CONSUMER_PAGE_ROWS);
            expect(bound.ROOT_BATCH_PAGE_MAX_BODY_BYTES)
                .to.be.at.least(bound.ROOT_BATCH_PAGE_MAX_ROWS * ARCHIVE_MAX_JSON_BYTES);
        });
    });
}

function registerHonestCases() {
    describe('honest pages', function () {
        it('drains every anchored batch in id order at the consumer page size', async function () {
            const db = rootStoreDb();
            holdAnchored(db, Array.from({ length: 23 }, (_, i) => body(100 + i)));
            const { seen, sizes } = await drainLikeConsumer(batchPages(db));
            expect(seen).to.deep.equal(Array.from({ length: 23 }, (_, i) => i + 1));
            expect(sizes).to.deep.equal([10, 10, 3]);
        });

        it('fills a consumer page with ten bodies at the builder size cap', async function () {
            const db = rootStoreDb();
            const atCap = body(ARCHIVE_MAX_JSON_BYTES);
            expect(Buffer.byteLength(atCap, 'utf8')).to.equal(ARCHIVE_MAX_JSON_BYTES);
            holdAnchored(db, Array.from({ length: 11 }, () => atCap));
            const pages = batchPages(db);
            const first = await pages(0, CONSUMER_PAGE_ROWS);
            expect(first.rows).to.have.lengthOf(CONSUMER_PAGE_ROWS);
            const next = await pages(first.rows[first.rows.length - 1].id, CONSUMER_PAGE_ROWS);
            expect(next.rows.map(r => r.id)).to.deep.equal([11]);
        });

        it('serves an empty page past the newest anchored batch', async function () {
            const db = rootStoreDb();
            holdAnchored(db, [body(64)]);
            const page = await batchPages(db)(1, CONSUMER_PAGE_ROWS);
            expect(page.rows).to.deep.equal([]);
            expect(page.count).to.equal(0);
        });
    });
}

describe('anchor_root_batches snapshot page bound', function () {
    this.timeout(120000);
    registerHostileCases();
    registerHonestCases();
});
