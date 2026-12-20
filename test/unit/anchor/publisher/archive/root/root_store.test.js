'use strict';

// Copyright (c) 2025-2026 Dankest, LLC
// SPDX-License-Identifier: AGPL-3.0-or-later

const crypto = require('crypto');
const { expect } = require('chai');
const sinon = require('sinon');
const methods = require('../../../../../../src/anchor/publisher/archive/root/root_store.js');

const AUTHOR = 'a'.repeat(64);

function leafRoot(kind, row) {
    const rowJson = JSON.stringify(row);
    const joined = Buffer.from(['XCAROW', '1', kind, rowJson].join('\0'));
    return crypto.createHash('sha256').update(Buffer.concat([Buffer.from([0]), joined])).digest('hex');
}

function fixture() {
    const row = { match_id: 'match-1', status: 'finalized' };
    const body = { v: 1, network: 'regtest', batch_seq: 7, matches: [row] };
    return {
        details: {
            network: 'regtest', rowRoot: leafRoot('matches', row), author: AUTHOR,
            batchSeq: 7, rowCount: 1, matchCount: 1, bodyJson: JSON.stringify(body)
        },
        body,
    };
}

function publisher() {
    return Object.assign({
        db: {
            createAnchorRootBatch: sinon.stub().resolves(),
            getAnchorRootBatch: sinon.stub().resolves([]),
        },
        peerManager: {
            broadcast: sinon.stub(),
            sendToPeer: sinon.stub().returns(true),
        },
    }, methods);
}

describe('ANCHOR row root store', function () {
    it('stores the exact body at proposal and signing time', async function () {
        const pub = publisher();
        const { details } = fixture();
        await pub.storeProposedRootArchive(details);
        await pub.storeSignedRootArchive(details);
        expect(pub.db.createAnchorRootBatch.callCount).to.equal(2);
        expect(pub.db.createAnchorRootBatch.firstCall.args[0]).to.include({
            rowRoot: details.rowRoot, rowCount: 1, matchCount: 1,
            bodyJson: details.bodyJson, status: 'proposed'
        });
        expect(pub.db.createAnchorRootBatch.secondCall.args[0].status).to.equal('signed');
        expect(pub.db.createAnchorRootBatch.firstCall.args[1][0]).to.include({
            kind: 'matches', leafIndex: 0, rowJson: JSON.stringify(fixture().body.matches[0])
        });
    });

    it('reads only the camelCase details its callers build', async function () {
        const pub = publisher();
        const { details } = fixture();
        const snake = { network: details.network, row_root: details.rowRoot, author: details.author,
            batch_seq: 7, row_count: 1, match_count: 1, body_json: details.bodyJson };
        let error;
        try { await pub.storeProposedRootArchive(snake); } catch (caught) { error = caught; }
        expect(error).to.be.an('error').with.property('message', 'archive root batch identity is invalid');
        expect(pub.db.createAnchorRootBatch.called).to.equal(false);
    });

    it('refuses a body whose recomputed root differs', async function () {
        const pub = publisher();
        const { details } = fixture();
        details.rowRoot = 'f'.repeat(64);
        let error;
        try { await pub.storeProposedRootArchive(details); } catch (caught) { error = caught; }
        expect(error).to.be.an('error').with.property('message',
            'archive body row root differs from announced root');
        expect(pub.db.createAnchorRootBatch.called).to.equal(false);
    });
});

describe('ANCHOR row root peer fetch', function () {
    it('fetches an unseen anchored body and validates it before storing', async function () {
        const pub = publisher();
        const { details } = fixture();
        const action = {
            network: details.network, row_root: details.rowRoot, author: details.author,
            batch_seq: details.batchSeq, row_count: 1, match_count: 1,
            anchor_txid: 'b'.repeat(64), doge_block: 90
        };
        expect(pub.requestRootArchiveRows(action)).to.equal(true);
        expect(pub.peerManager.broadcast.calledOnceWithExactly('XANCROWS_REQ', {
            network: 'regtest', row_root: details.rowRoot
        })).to.equal(true);
        const accepted = await pub.handleRows({ data: {
            network: 'regtest', row_root: details.rowRoot, author: 'c'.repeat(64),
            batch_seq: 3, row_count: 1, match_count: 1, body_json: details.bodyJson
        }});
        expect(accepted).to.equal(true);
        expect(pub.db.createAnchorRootBatch.calledOnce).to.equal(true);
        expect(pub.db.createAnchorRootBatch.firstCall.args[0]).to.include({
            status: 'anchored', anchorTxid: action.anchor_txid, dogeBlock: 90
        });
    });

    it('keeps a mismatched peer body pending and unstored', async function () {
        const pub = publisher();
        const { details } = fixture();
        pub.requestRootArchiveRows({
            network: 'regtest', row_root: details.rowRoot, author: AUTHOR,
            batch_seq: 7, row_count: 1, match_count: 1
        });
        const badBody = JSON.stringify({ ...fixture().body, matches: [{ match_id: 'other' }] });
        const accepted = await pub.handleRows({ data: {
            network: 'regtest', row_root: details.rowRoot, author: AUTHOR,
            batch_seq: 7, row_count: 1, match_count: 1, body_json: badBody
        }});
        expect(accepted).to.equal(false);
        expect(pub.db.createAnchorRootBatch.called).to.equal(false);
        expect(pub.anchorRootRowRequests.size).to.equal(1);
    });

    it('answers a peer request with the exact stored body', async function () {
        const pub = publisher();
        const { details } = fixture();
        pub.db.getAnchorRootBatch.resolves([{
            author: AUTHOR, batch_seq: 7, row_count: 1, match_count: 1,
            body_json: details.bodyJson
        }]);
        const sent = await pub.handleRowsReq({ sender: 'peer-1', data: {
            network: 'regtest', row_root: details.rowRoot
        }});
        expect(sent).to.equal(true);
        expect(pub.peerManager.sendToPeer.calledOnce).to.equal(true);
        expect(pub.peerManager.sendToPeer.firstCall.args[2].body_json).to.equal(details.bodyJson);
    });
});
