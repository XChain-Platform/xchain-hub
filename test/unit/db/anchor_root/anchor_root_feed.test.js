'use strict';

// Copyright (c) 2025-2026 Dankest, LLC
// SPDX-License-Identifier: AGPL-3.0-or-later

// The hub-DB mirror feed of the anchored row store: id-paged snapshot pages that serve
// only anchored batches and their leaves, ready-frame ceilings that match those pages,
// and a live stream that sends the batch body and leaves. The id order guarantee is
// tested end to end: a batch stored before a later one but anchored after it must still
// be reached by a mirror whose since_id cursor already passed the later one.

const { expect } = require('chai');
const merkle = require('../../../../src/consensus/merkle.js');
const rootStore = require('../../../../src/anchor/publisher/archive/root/root_store.js');
const rootMirror = require('../../../../src/anchor/publisher/archive/root/root_mirror.js');
const rootObserved = require('../../../../src/anchor/publisher/archive/root/root_observed.js');
const { mountAnchorRootSnapshots } = require('../../../../src/api/rest/anchor_root_snapshot.js');
const { HUB_SCHEMA_VERSION } = require('../../../../src/hub_schema_version.js');
const { rootStoreDb } = require('./support/root_store_fake.js');

const AUTHOR = 'a'.repeat(64);

function archive(seq, count) {
    const matches = Array.from({ length: count }, (_, i) => ({ match_id: 'm-' + seq + '-' + i }));
    const body = { v: 1, network: 'regtest', batch_seq: seq, matches };
    return { network: 'regtest', rowRoot: merkle.archiveRowRoot(body), author: AUTHOR, batchSeq: seq,
        rowCount: count, matchCount: count, bodyJson: JSON.stringify(body) };
}

function publisher(db) {
    const events = [];
    const pub = Object.assign({ db, hub: { hubDbBroadcaster: {
        subscribers: new Set(['indexer']), broadcastRow: event => events.push(event), dropAllForResync() {}
    } } }, rootStore, rootMirror, rootObserved);
    pub.verifyRootArchiveOnChain = async () => 'verified';
    pub.events = events;
    pub.anchorOnChain = (details, txid) => {
        pub.observedRootArchiveKey = () => ({ cp: { network: 'regtest' }, row_root: details.rowRoot,
            row_count: details.rowCount, match_count: details.matchCount, doge_block: 500 });
        return pub.settleObservedRootArchive({ batch_seq: details.batchSeq, txid }, AUTHOR);
    };
    return pub;
}

function snapshotRoutes(db) {
    const routes = {};
    const app = { get(path, handler) { routes[path] = handler; } };
    const pageQuery = req => ({ since: Number(req.query.since_id || 0), limit: Number(req.query.limit || 10000) });
    mountAnchorRootSnapshots(app, { hub: { db }, logger: { error() {} }, bigIntReplacer: null },
        { admissionHeightsForSnapshot: () => ({}), landedForSnapshot: () => ({}), pageQuery });
    return async (table, since) => {
        let body = null;
        const res = { type() { return this; }, status() { return this; }, json(b) { body = b; }, send(text) { body = JSON.parse(text); } };
        await routes['/hub-db/snapshot/' + table]({ query: { since_id: String(since), limit: '10000' } }, res);
        return body;
    };
}

function registerOrderingCase() {
    it('reaches a batch anchored after a later one the mirror already paged past', async function () {
        const db = rootStoreDb();
        const pub = publisher(db);
        const page = snapshotRoutes(db);
        const early = archive(1, 3), late = archive(2, 2);
        await pub.storeProposedRootArchive(early);
        await pub.storeProposedRootArchive(late);
        await pub.anchorOnChain(late, 'b'.repeat(64));

        const firstBatches = await page('anchor_root_batches', 0);
        const firstRows = await page('anchor_root_rows', 0);
        expect(firstBatches.rows.map(b => b.row_root)).to.deep.equal([late.rowRoot]);
        expect(firstRows.rows).to.have.lengthOf(2);
        const batchCursor = firstBatches.rows[0].id;
        const rowCursor = Math.max(...firstRows.rows.map(r => r.id));

        await pub.anchorOnChain(early, 'c'.repeat(64));
        const nextBatches = await page('anchor_root_batches', batchCursor);
        const nextRows = await page('anchor_root_rows', rowCursor);
        expect(nextBatches.rows.map(b => b.row_root)).to.deep.equal([early.rowRoot]);
        expect(nextRows.rows.map(r => r.leaf_index)).to.deep.equal([0, 1, 2]);
        expect(nextRows.rows.every(r => r.row_root === early.rowRoot)).to.equal(true);
    });

    it('serves no proposed, signed or abandoned batch and none of its leaves', async function () {
        const db = rootStoreDb();
        const pub = publisher(db);
        const page = snapshotRoutes(db);
        await pub.storeProposedRootArchive(archive(1, 2));
        await pub.storeSignedRootArchive(archive(2, 2));
        expect((await page('anchor_root_batches', 0)).rows).to.deep.equal([]);
        expect((await page('anchor_root_rows', 0)).rows).to.deep.equal([]);
    });

    it('stores the wrapper checkpoint identity with a signed body', async function () {
        const db = rootStoreDb();
        const pub = publisher(db);
        const batch = { ...archive(3, 2), cp: {
            chain: 'BTC', network: 'regtest', block_index: 981282, checkpoint_seq: 981288
        } };
        await pub.storeSignedRootArchive(batch);
        expect(db.state.batches[0]).to.include({
            chain: 'BTC', block_index: 981282, checkpoint_seq: 981288, status: 'signed'
        });
    });
}

function registerStreamCases() {
    it('streams one complete batch row per anchoring', async function () {
        const db = rootStoreDb();
        const pub = publisher(db);
        const batch = archive(4, 3);
        await pub.storeSignedRootArchive(batch);
        expect(pub.events).to.deep.equal([]);
        await pub.anchorOnChain(batch, 'd'.repeat(64));
        expect(pub.events.map(e => e.table)).to.deep.equal(['anchor_root_batches']);
        expect(pub.events[0].row).to.include({ status: 'anchored', anchor_txid: 'd'.repeat(64), doge_block: 500 });
        expect(pub.events[0].row).to.include({ row_count: 3, match_count: 3,
            body_json: batch.bodyJson });
        expect(pub.events[0].row).not.to.have.property('root_only');
        await pub.anchorOnChain(batch, 'd'.repeat(64));
        expect(pub.events).to.have.lengthOf(1);
    });

    it('streams a leader-stored anchored batch and a peer-fetched one at store time', async function () {
        const db = rootStoreDb();
        const pub = publisher(db);
        await pub.storeAnchoredRootArchive(archive(5, 2));
        expect(pub.events.map(e => e.table)).to.deep.equal(['anchor_root_batches']);
        expect(pub.events[0].row).to.include({ row_count: 2, match_count: 2 });
        expect(pub.events[0].row.body_json).to.equal(archive(5, 2).bodyJson);
    });

    it('streams every leaf to a live mirror that requested root rows', async function () {
        const db = rootStoreDb();
        const pub = publisher(db);
        pub.hub.hubDbBroadcaster.getSubscriberCountFor = () => 1;
        const batch = archive(11, 3);
        await pub.storeAnchoredRootArchive(batch);
        expect(pub.events.map(event => event.table)).to.deep.equal([
            'anchor_root_batches', 'anchor_root_rows', 'anchor_root_rows', 'anchor_root_rows'
        ]);
        expect(pub.events[0].row.body_json).to.equal(batch.bodyJson);
        expect(pub.events.slice(1).map(event => event.row.leaf_index)).to.deep.equal([0, 1, 2]);
    });
}

function registerStreamBoundaryCases() {
    it('forces a paged snapshot resync instead of overflowing a live mirror with a large body', async function () {
        const bodyJson = JSON.stringify({ pad: 'x'.repeat(300000) });
        const drops = [];
        const db = {
            getAnchorRootBatchAnchored: async () => [{ id: 1, network: 'regtest',
                row_root: 'a'.repeat(64), author: AUTHOR, batch_seq: 12, row_count: 40,
                match_count: 0, body_json: bodyJson, status: 'anchored' }],
            findAnchorRootRowsAnchoredByRoot: async () => { throw new Error('live leaves must not be read'); }
        };
        const events = [];
        let rootSubscribers = 1;
        const pub = Object.assign({ db, hub: { hubDbBroadcaster: {
            subscribers: new Set(['indexer']),
            getSubscriberCountFor: table => (table === 'anchor_root_rows' || table === 'anchor_root_batches')
                ? rootSubscribers : 0,
            dropAllForResync(reason, table) { drops.push({ reason, table }); rootSubscribers = 0; },
            broadcastRow: event => events.push(event)
        } } }, rootMirror);
        await pub.broadcastAnchoredRootBatch('regtest', 'a'.repeat(64), true);
        expect(drops).to.deep.equal([{
            reason: 'large anchor_root batch available', table: 'anchor_root_rows'
        }]);
        expect(events).to.deep.equal([]);
    });

    it('reads and streams nothing when no subscriber asked for the root tables', async function () {
        const db = rootStoreDb();
        const pub = publisher(db);
        const b = pub.hub.hubDbBroadcaster;
        b.getSubscriberCountFor = () => 0;
        let reads = 0;
        const read = db.getAnchorRootBatchAnchored;
        db.getAnchorRootBatchAnchored = (...args) => { reads++; return read.apply(db, args); };
        await pub.storeAnchoredRootArchive(archive(10, 2));
        expect(pub.events).to.deep.equal([]);
        expect(reads).to.equal(0);
    });

    it('re-streams only the batch row when an anchored batch learns its DOGE block', async function () {
        const db = rootStoreDb();
        const pub = publisher(db);
        const batch = archive(6, 2);
        await pub.storeAnchoredRootArchive({ ...batch, anchorTxid: 'e'.repeat(64) });
        pub.events.length = 0;
        await pub.anchorOnChain(batch, 'e'.repeat(64));
        expect(pub.events.map(e => e.table)).to.deep.equal(['anchor_root_batches']);
        expect(pub.events[0].row.doge_block).to.equal(500);
    });
}

function registerPageAndCeilingCases() {
    it('stamps the unchanged hub schema version on both pages and serves every mirror column', async function () {
        const db = rootStoreDb();
        const pub = publisher(db);
        await pub.storeAnchoredRootArchive(archive(7, 1));
        const page = snapshotRoutes(db);
        const batches = await page('anchor_root_batches', 0);
        const rows = await page('anchor_root_rows', 0);
        expect(HUB_SCHEMA_VERSION).to.equal(11);
        expect(batches.schema_version).to.equal(11);
        expect(rows.schema_version).to.equal(11);
        expect(batches.rows[0]).to.include.keys('id', 'row_root', 'body_json', 'status', 'doge_block');
        expect(rows.rows[0]).to.include.keys('id', 'row_root', 'leaf_index', 'kind', 'row_key', 'row_json', 'leaf_hash');
    });

    it('advertises ready-frame ceilings that the anchored pages reach', async function () {
        const db = rootStoreDb();
        const pub = publisher(db);
        await pub.storeAnchoredRootArchive(archive(8, 2));
        await pub.storeProposedRootArchive(archive(9, 3));
        const batchMax = (await db.getAnchorRootBatchesMaxAnchoredId())[0].max_id;
        const rowMax = (await db.getAnchorRootRowsMaxAnchoredId())[0].max_id;
        const page = snapshotRoutes(db);
        expect(batchMax).to.equal(Math.max(...(await page('anchor_root_batches', 0)).rows.map(r => r.id)));
        expect(rowMax).to.equal(Math.max(...(await page('anchor_root_rows', 0)).rows.map(r => r.id)));
        expect(rowMax).to.be.below(db.state.rowId);
    });
}

describe('anchored row store hub-DB mirror feed', function () {
    registerOrderingCase();
    registerStreamCases();
    registerStreamBoundaryCases();
    registerPageAndCeilingCases();
});
