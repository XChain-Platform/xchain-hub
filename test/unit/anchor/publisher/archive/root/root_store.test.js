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
            network: 'regtest', row_root: details.rowRoot, cursor: 0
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

    it('answers a peer request with a bounded page of the exact stored body', async function () {
        const pub = publisher();
        const { details } = fixture();
        pub.db.getAnchorRootBatch.resolves([{
            author: AUTHOR, batch_seq: 7, row_count: 1, match_count: 1,
            body_json: details.bodyJson
        }]);
        const sent = await pub.handleRowsReq({ sender: 'peer-1', data: {
            network: 'regtest', row_root: details.rowRoot, cursor: 0
        }});
        expect(sent).to.equal(true);
        expect(pub.peerManager.sendToPeer.calledOnce).to.equal(true);
        const page = pub.peerManager.sendToPeer.firstCall.args[2];
        expect(Buffer.from(page.body_b64, 'base64url').toString('utf8')).to.equal(details.bodyJson);
        expect(page).to.include({ cursor: 0, next_cursor: Buffer.byteLength(details.bodyJson), done: true });
        expect(page).not.to.have.property('body_json');
    });
});

describe('ANCHOR row root peer fetch', function () {
    it('answers a legacy cursorless request only when the old reply is bounded', async function () {
        const pub = publisher();
        pub.peerManager.config = { P2P_MAX_PAYLOAD: 2048 };
        const { details } = fixture();
        pub.db.getAnchorRootBatch.resolves([{
            author: AUTHOR, batch_seq: 7, row_count: 1, match_count: 1,
            body_json: details.bodyJson
        }]);
        expect(await pub.handleRowsReq({ sender: 'old-peer', data: {
            network: 'regtest', row_root: details.rowRoot
        }})).to.equal(true);
        expect(pub.peerManager.sendToPeer.firstCall.args[2]).to.include({ body_json: details.bodyJson });

        pub.peerManager.sendToPeer.resetHistory();
        pub.db.getAnchorRootBatch.resolves([{
            author: AUTHOR, batch_seq: 7, row_count: 1, match_count: 1,
            body_json: 'x'.repeat(2048)
        }]);
        expect(await pub.handleRowsReq({ sender: 'old-peer', data: {
            network: 'regtest', row_root: details.rowRoot
        }})).to.equal(false);
        expect(pub.peerManager.sendToPeer.called).to.equal(false);
    });
});

describe('ANCHOR row root peer fetch', function () {
    it('pages a large body, backfills its rows before storing, and stays idempotent', async function () {
        const { details, body } = fixture();
        details.bodyJson = JSON.stringify({ ...body, pad: 'x'.repeat(12000) });
        const requests = [];
        const pages = [];
        const events = [];
        const pendingMatches = new Set(['match-1']);
        const follower = Object.assign({
            db: { createAnchorRootBatch: async () => { events.push('store'); return { anchored: true }; } },
            backfillBatch: async (_seq, matches) => {
                events.push('backfill');
                for(const match of matches) pendingMatches.delete(match.match_id);
            },
            peerManager: {
                config: { P2P_MAX_PAYLOAD: 2048 },
                broadcast: (_type, data) => requests.push(data),
                sendToPeer: (_peer, _type, data) => { requests.push(data); return true; }
            }
        }, methods);
        const leader = Object.assign({
            db: { getAnchorRootBatch: async () => [{
                author: AUTHOR, batch_seq: 7, row_count: 1, match_count: 1,
                body_json: details.bodyJson
            }] },
            peerManager: {
                config: { P2P_MAX_PAYLOAD: 2048 },
                sendToPeer: (_peer, _type, data) => { pages.push(data); return true; }
            }
        }, methods);
        const action = { network: 'regtest', row_root: details.rowRoot, author: AUTHOR,
            batch_seq: 7, row_count: 1, match_count: 1, anchor_txid: 'b'.repeat(64) };

        follower.requestRootArchiveRows(action);
        while(requests.length){
            const request = requests.shift();
            await leader.handleRowsReq({ sender: 'follower', data: request });
            const page = pages.shift();
            expect(await follower.handleRows({ sender: 'leader', data: page })).to.equal(true);
        }

        expect(events.slice(0, 2)).to.deep.equal(['backfill', 'store']);
        expect(pendingMatches.size).to.equal(0);
        expect(follower.anchorRootRowRequests.size).to.equal(0);
        await follower.settleRootArchiveBody({
            network: 'regtest', rowRoot: details.rowRoot, author: AUTHOR,
            batchSeq: 7, rowCount: 1, matchCount: 1, anchorTxid: 'b'.repeat(64)
        }, details.bodyJson);
        expect(pendingMatches.size).to.equal(0);
    });
});
