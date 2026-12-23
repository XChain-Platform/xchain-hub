'use strict';

// Copyright (c) 2025-2026 Dankest, LLC
// SPDX-License-Identifier: AGPL-3.0-or-later

const { EventEmitter } = require('node:events');
const { expect } = require('chai');
const sinon = require('sinon');
const StateAnchorPublisher = require('../../../src/anchor/publisher.js');
const rootMirror = require('../../../src/anchor/publisher/archive/root/root_mirror.js');

const AUTHOR = 'a'.repeat(64);
const TXID = 'b'.repeat(64);
const ROW_ROOT = 'c'.repeat(64);
const HEARTBEAT_MS = 15000;

function nextTurn() {
    return new Promise(resolve => setImmediate(resolve));
}

function fixture() {
    let advertisedFloor = 17;
    let followerStatus = 'signed';
    const frames = [];
    const peers = new EventEmitter();
    peers.config = { P2P_MAX_PAYLOAD: 4096, P2P_HEARTBEAT_INTERVAL: HEARTBEAT_MS };
    peers.peers = new Map();
    peers.peerSettledRootSeq = () => advertisedFloor;
    peers.sendToPeer = (peer, type, data) => {
        frames.push({ peer, type, data });
        if(type === StateAnchorPublisher.XANC_FINALIZED && Number(data.batch_seq) === 18)
            followerStatus = 'anchored';
        return true;
    };

    const pub = Object.create(StateAnchorPublisher.prototype);
    Object.assign(pub, {
        network: 'regtest', peerManager: peers,
        identity: { getPubkeyHex: () => AUTHOR, sign: () => 'd'.repeat(128) },
        db: {
            findAnchorRootBatchesAnchoredByAuthorAfter: async (_network, _author, floor) =>
                floor < 18 ? [{ network: 'regtest', author: AUTHOR, batch_seq: 18,
                    row_root: ROW_ROOT, row_count: 1, match_count: 0,
                    status: 'anchored', anchor_txid: TXID }] : [],
            findAnchorWrapperCheckpointsByTxids: async () => [{
                anchor_txid: TXID, chain: 'BTC', network: 'regtest',
                block_index: 100, checkpoint_seq: 4, snapshot_block: 100
            }]
        },
        handleMessage() {}
    });
    pub.listenToPeers();
    peers.peers.set('peer', { state: 'open', validatorAddr: 'peer' });

    return {
        pub, peers, frames,
        heartbeat() {
            peers.emit('message', { type: 'HEARTBEAT', sender: 'peer', data: {} });
        },
        setFloor(value) { advertisedFloor = value; },
        followerStatus: () => followerStatus
    };
}

describe('rootframe heartbeat replay acceptance', function () {
    afterEach(function () { sinon.restore(); });

    it('settles a connected peer that missed FINALIZED on its next heartbeat', async function () {
        const f = fixture();
        f.heartbeat();
        await nextTurn();

        expect(f.frames.filter(frame => frame.type === StateAnchorPublisher.XANC_FINALIZED))
            .to.have.lengthOf(1);
        expect(f.followerStatus()).to.equal('anchored');
        f.pub.stopListeningToPeers();
    });

    it('does not replay FINALIZED when the connected peer advertises the settled batch', async function () {
        const f = fixture();
        f.setFloor(18);
        f.heartbeat();
        await nextTurn();

        expect(f.frames.filter(frame => frame.type === StateAnchorPublisher.XANC_FINALIZED))
            .to.have.lengthOf(0);
        f.pub.stopListeningToPeers();
    });

    it('bounds a stale peer to two FINALIZED replays over ten heartbeats', async function () {
        let now = 1000000;
        sinon.stub(Date, 'now').callsFake(() => now);
        const f = fixture();

        for(let heartbeat = 0; heartbeat < 10; heartbeat++){
            f.heartbeat();
            await nextTurn();
            now += HEARTBEAT_MS;
        }

        const finalized = f.frames.filter(frame => frame.type === StateAnchorPublisher.XANC_FINALIZED);
        expect(finalized).to.have.lengthOf(2);
        expect(finalized.every(frame => Buffer.byteLength(JSON.stringify(frame.data), 'utf8') < 4096))
            .to.equal(true);
        f.pub.stopListeningToPeers();
    });
});

describe('rootframe mirror completeness acceptance', function () {
    it('resyncs without advertising a small batch when its committed leaf read is short', async function () {
        const events = [];
        const drops = [];
        await rootMirror.broadcastAnchoredRootBatch.call({
            hub: { hubDbBroadcaster: {
                subscribers: new Set(['peer']), getSubscriberCountFor: () => 1,
                broadcastRow: event => events.push(event),
                dropAllForResync: (reason, table) => drops.push({ reason, table })
            } },
            db: {
                getAnchorRootBatchAnchored: async () => [{
                    id: 1, network: 'regtest', row_root: ROW_ROOT, author: AUTHOR,
                    batch_seq: 18, row_count: 2, match_count: 0, body_json: '{}',
                    status: 'anchored', anchor_txid: TXID
                }],
                findAnchorRootRowsAnchoredByRoot: async () => [{ leaf_index: 0 }]
            }
        }, 'regtest', ROW_ROOT, true);

        expect(events).to.deep.equal([]);
        expect(drops).to.deep.equal([{
            reason: 'anchor_root mirror gap', table: 'anchor_root_batches'
        }]);
    });
});
