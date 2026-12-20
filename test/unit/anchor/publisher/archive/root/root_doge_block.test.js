'use strict';

// Copyright © 2025-2026 Dankest, LLC
// SPDX-License-Identifier: AGPL-3.0-or-later

const { expect } = require('chai');
const sinon = require('sinon');
const observed = require('../../../../../../src/anchor/publisher/archive/root/root_observed.js');
const rootStore = require('../../../../../../src/anchor/publisher/archive/root/root_store.js');
const fixture = require('../../../../../fixtures/anchor_row_root.json');

const LEADER = '2'.repeat(64);
const TXID = 'f'.repeat(64);
const ROOT = fixture.roots[3];
const CP = { chain: 'BTC', network: 'regtest', block_index: 100, checkpoint_seq: 7 };

function indexerRow(overrides) {
    return Object.assign({
        exists: true, status: 'valid', txid: TXID, row_root: ROOT, row_count: 3, match_count: 2,
        confirmations: 3, block_index_doge: 812345
    }, overrides);
}

function observer(overrides) {
    const publisher = Object.assign({}, observed, {
        _observedArchiveLeadersCap: 8,
        dogeConfirmations: 2,
        indexers: { DOGE: { url: 'http://indexer' } },
        verifyArchiveIdentityOnChain: async () => 'verified',
        indexerCall: sinon.stub().resolves(indexerRow()),
        db: {
            getAnchorRootBatch: async () => [{ row_root: ROOT }],
            updateAnchorRootBatchAnchored: sinon.stub().resolves()
        },
        requestRootArchiveRows: sinon.stub().returns(true)
    }, overrides);
    publisher.recordObservedRootArchiveKey(7, LEADER, { cp: CP, rowRoot: ROOT, rowCount: 3, matchCount: 2 });
    return publisher;
}

function verify(publisher) {
    return publisher.verifyRootArchiveOnChain({ txid: TXID }, publisher.observedRootArchiveKey(7, LEADER));
}

describe('row-root batch DOGE block', function () {
    it('asks the indexer with the full wrapper identity and remembers the anchor block', async function () {
        const publisher = observer();
        const key = publisher.observedRootArchiveKey(7, LEADER);
        expect(await publisher.verifyRootArchiveOnChain({ txid: TXID }, key)).to.equal('verified');
        expect(publisher.indexerCall.firstCall.args).to.deep.equal(['DOGE', 'getarchiveanchorbyroot', {
            chain: 'BTC', network: 'regtest', block_index: 100, checkpoint_seq: 7,
            row_root: ROOT, row_count: 3, match_count: 2
        }]);
        expect(key.doge_block).to.equal(812345);
    });

    it('stores the observed DOGE block when a held batch becomes anchored', async function () {
        const publisher = observer();
        await verify(publisher);
        expect(await publisher.settleObservedRootArchive({ batch_seq: 7, txid: TXID }, LEADER)).to.equal(true);
        expect(publisher.db.updateAnchorRootBatchAnchored.calledOnceWithExactly(
            'regtest', ROOT, TXID, 812345)).to.equal(true);
    });

    it('hands the DOGE block to the peer fetch for a batch this hub never held', async function () {
        const publisher = observer({ db: { getAnchorRootBatch: async () => [] } });
        await verify(publisher);
        await publisher.settleObservedRootArchive({ batch_seq: 7, txid: TXID }, LEADER);
        expect(publisher.requestRootArchiveRows.firstCall.args[0]).to.include({
            network: 'regtest', row_root: ROOT, anchor_txid: TXID, doge_block: 812345
        });
    });

});

// One suite title across two blocks keeps each block inside the function-length limit.
describe('row-root batch DOGE block', function () {
    it('stores the DOGE block with a peer body fetched for an anchored batch', async function () {
        const body = { v: 1, network: 'regtest', batch_seq: 7, matches: [] };
        for (const [kind, row] of fixture.rows.slice(0, 3)) {
            if (!body[kind]) body[kind] = [];
            body[kind].push(row);
        }
        const stored = [];
        const publisher = observer({
            db: { getAnchorRootBatch: async () => [], createAnchorRootBatch: async batch => stored.push(batch) },
            peerManager: { broadcast: () => {} }
        });
        Object.assign(publisher, {
            requestRootArchiveRows: rootStore.requestRootArchiveRows, handleRows: rootStore.handleRows,
            storeRootArchive: rootStore.storeRootArchive, storeAnchoredRootArchive: rootStore.storeAnchoredRootArchive
        });
        await verify(publisher);
        await publisher.settleObservedRootArchive({ batch_seq: 7, txid: TXID }, LEADER);
        expect(await publisher.handleRows({ data: {
            network: 'regtest', row_root: ROOT, author: LEADER, batch_seq: 7, row_count: 3, match_count: 2,
            body_json: JSON.stringify(body)
        } })).to.equal(true);
        expect(stored[0]).to.include({ status: 'anchored', anchorTxid: TXID, dogeBlock: 812345 });
    });

    it('leaves the block unset when the indexer row carries none', async function () {
        const publisher = observer();
        publisher.indexerCall = sinon.stub().resolves(indexerRow({ block_index_doge: null }));
        expect(await verify(publisher)).to.equal('verified');
        await publisher.settleObservedRootArchive({ batch_seq: 7, txid: TXID }, LEADER);
        expect(publisher.db.updateAnchorRootBatchAnchored.firstCall.args[3]).to.equal(null);
    });

    it('does not record a block from a shallow anchor', async function () {
        const publisher = observer();
        publisher.indexerCall = sinon.stub().resolves(indexerRow({ confirmations: 1 }));
        const key = publisher.observedRootArchiveKey(7, LEADER);
        expect(await publisher.verifyRootArchiveOnChain({ txid: TXID }, key)).to.equal('shallow');
        expect(key.doge_block).to.equal(undefined);
    });
});
