'use strict';

const crypto = require('crypto');
const { expect } = require('chai');
const sinon = require('sinon');
const methods = require('../../../../../../src/anchor/publisher/archive/root/root_store.js');

const AUTHOR = 'a'.repeat(64);

function fixture(pad = 0) {
    const row = { match_id: 'm1', status: 'finalized' };
    const body = { v: 1, network: 'regtest', batch_seq: 18, matches: [row], pad: 'x'.repeat(pad) };
    const rowJson = JSON.stringify(row);
    const leaf = crypto.createHash('sha256').update(Buffer.concat([
        Buffer.from([0]), Buffer.from(['XCAROW', '1', 'matches', rowJson].join('\0'))
    ])).digest('hex');
    return { bodyJson: JSON.stringify(body), rowRoot: leaf };
}

function manager(peers) {
    const sent = [];
    const pm = {
        config: { P2P_MAX_PAYLOAD: 1048576 },
        peers: new Map(peers.map(peer => [peer.addr, {
            state: 'open', validatorAddr: peer.sender, signing_pubkey: peer.pubkey
        }])),
        peerRules: new Map(peers.map(peer => [peer.sender, {
            anchorRootProtocol: peer.protocol
        }])),
        peerSupportsAnchorRootProtocol(sender) {
            const rule = this.peerRules.get(sender);
            return !!rule && rule.anchorRootProtocol >= 1;
        },
        sendToPeer(addr, type, data) { sent.push({ addr, type, data }); return true; },
        broadcast: sinon.spy()
    };
    pm.sent = sent;
    return pm;
}

describe('row-root transport hardening', function () {
    it('requests pages only from a peer that advertised the signed protocol capability', function () {
        const pm = manager([
            { addr: 'old-socket', sender: 'old', pubkey: 'b'.repeat(64), protocol: 0 },
            { addr: 'new-socket', sender: 'new', pubkey: AUTHOR, protocol: 1 }
        ]);
        const f = fixture();
        const pub = Object.assign({ peerManager: pm }, methods);
        expect(pub.requestRootArchiveRows({ network: 'regtest', row_root: f.rowRoot, author: AUTHOR,
            batch_seq: 18, row_count: 1, match_count: 1, anchor_txid: 'f'.repeat(64) })).to.equal(true);
        expect(pm.sent).to.have.lengthOf(1);
        expect(pm.sent[0]).to.include({ addr: 'new-socket', type: 'XANCROWS_REQ' });
        expect(pm.broadcast.called).to.equal(false);
    });

    it('binds a fetch to one responder and retries another after a poisoned final body', async function () {
        const pm = manager([
            { addr: 'a-socket', sender: 'a-peer', pubkey: 'b'.repeat(64), protocol: 1 },
            { addr: 'b-socket', sender: 'b-peer', pubkey: 'c'.repeat(64), protocol: 1 }
        ]);
        const f = fixture();
        const pub = Object.assign({
            peerManager: pm,
            db: { createAnchorRootBatch: sinon.stub().resolves({ anchored: true }) },
            backfillBatch: sinon.stub().resolves()
        }, methods);
        pub.requestRootArchiveRows({ network: 'regtest', row_root: f.rowRoot, author: AUTHOR,
            batch_seq: 18, row_count: 1, match_count: 1, anchor_txid: 'f'.repeat(64) });
        expect(await pub.handleRows({ sender: 'b-peer', data: {
            network: 'regtest', row_root: f.rowRoot, row_count: 1, match_count: 1,
            body_json: f.bodyJson
        }})).to.equal(false);
        expect(await pub.handleRows({ sender: 'a-peer', data: {
            network: 'regtest', row_root: f.rowRoot, row_count: 1, match_count: 1,
            body_json: JSON.stringify({ v: 1, network: 'regtest', batch_seq: 18,
                matches: [{ match_id: 'poison' }] })
        }})).to.equal(false);
        const pending = [...pub.anchorRootRowRequests.values()][0];
        expect(pending).to.include({ responder: 'b-peer', receivedBytes: 0, nextCursor: 0 });
        expect(pm.sent.map(send => send.addr)).to.deep.equal(['a-socket', 'b-socket']);
    });
});

describe('row-root transport hardening', function () {
    it('retries another capable responder when the first responder stays silent', async function () {
        const clock = sinon.useFakeTimers();
        try {
            const pm = manager([
                { addr: 'a-socket', sender: 'a-peer', pubkey: AUTHOR, protocol: 1 },
                { addr: 'b-socket', sender: 'b-peer', pubkey: 'b'.repeat(64), protocol: 1 }
            ]);
            const f = fixture();
            const pub = Object.assign({ peerManager: pm, anchorRootResponderTimeoutMs: 100 }, methods);
            pub.requestRootArchiveRows({ network: 'regtest', row_root: f.rowRoot, author: AUTHOR,
                batch_seq: 18, row_count: 1, match_count: 1, anchor_txid: 'f'.repeat(64) });
            expect(pm.sent.map(send => send.addr)).to.deep.equal(['a-socket']);

            await clock.tickAsync(101);

            expect(pm.sent.map(send => send.addr)).to.deep.equal(['a-socket', 'b-socket']);
            expect([...pub.anchorRootRowRequests.values()][0]).to.include({ responder: 'b-peer' });
        } finally {
            clock.restore();
        }
    });
});

describe('row-root transport hardening', function () {
    it('keeps sign and settle fetches for one root isolated by purpose', function () {
        const pm = manager([{ addr: 'peer-socket', sender: 'peer', pubkey: AUTHOR, protocol: 1 }]);
        const f = fixture();
        const pub = Object.assign({ peerManager: pm }, methods);
        pub.requestRootArchiveRows({ network: 'regtest', row_root: f.rowRoot, author: AUTHOR,
            batch_seq: 18, row_count: 1, match_count: 1, anchor_txid: 'f'.repeat(64) });
        pub.requestRootArchiveSignBody({ network: 'regtest', rowRoot: f.rowRoot, author: AUTHOR,
            batchSeq: 18, rowCount: 1, matchCount: 1, signContext: {} });
        expect([...pub.anchorRootRowRequests.keys()].sort()).to.deep.equal([
            'settle|regtest|' + f.rowRoot, 'sign|regtest|' + f.rowRoot
        ]);
    });
});

describe('row-root transport hardening', function () {
    it('caps every page envelope at 256 KiB and reads the stored body once per transfer', async function () {
        const f = fixture(700000);
        const pages = [];
        const db = { getAnchorRootBatch: sinon.stub().resolves([{
            author: AUTHOR, batch_seq: 18, row_count: 1, match_count: 1, body_json: f.bodyJson
        }]) };
        const pub = Object.assign({
            db,
            peerManager: { config: { P2P_MAX_PAYLOAD: 1048576 },
                sendToPeer(_peer, type, data) { pages.push({ type, data }); return true; } }
        }, methods);
        let cursor = 0;
        do {
            await pub.handleRowsReq({ sender: 'peer', data: {
                network: 'regtest', row_root: f.rowRoot, cursor
            }});
            cursor = pages[pages.length - 1].data.next_cursor;
        } while(!pages[pages.length - 1].data.done);
        expect(db.getAnchorRootBatch.callCount).to.equal(1);
        const sizes = pages.map(page => Buffer.byteLength(JSON.stringify({
            type: page.type, data: page.data
        })));
        expect(Math.max(...sizes)).to.be.at.most(256 * 1024);
    });
});
