'use strict';

// Copyright (c) 2025-2026 Dankest, LLC
// SPDX-License-Identifier: AGPL-3.0-or-later

const { expect } = require('chai');
const StateAnchorPublisher = require('../../../../../../src/anchor/publisher');
const rootRound = require('../../../../../../src/anchor/publisher/archive/root/root_round.js');
const rootStore = require('../../../../../../src/anchor/publisher/archive/root/root_store.js');
const rootMirror = require('../../../../../../src/anchor/publisher/archive/root/root_mirror.js');
const { ARCHIVE_MAX_JSON_BYTES } = require('../../../../../../src/anchor/publisher/constants.js');

const TXID = 'ab'.repeat(32);
const ROW_ROOT = 'cd'.repeat(32);
const CP = {
    chain: 'BTC', network: 'regtest', block_index: 100,
    checkpoint_seq: 4, snapshot_block: 100
};

function wireBytes(type, data) {
    return Buffer.byteLength(JSON.stringify({
        type, id: 'v1:publisher:1:00000000-0000-0000-0000-000000000000',
        sender: 'publisher', timestamp: 1, data,
        sig_pubkey: 'a'.repeat(64), sig: 'b'.repeat(128)
    }));
}

function limitedPeer(maxPayload, follower) {
    return {
        connected: true,
        frames: [],
        broadcast(type, data) {
            const frame = JSON.stringify({
                type, id: 'v1:publisher:1:00000000-0000-0000-0000-000000000000',
                sender: 'publisher', timestamp: 1, data,
                sig_pubkey: 'a'.repeat(64), sig: 'b'.repeat(128)
            });
            this.frames.push({ type, bytes: Buffer.byteLength(frame), delivered: this.connected });
            if (Buffer.byteLength(frame) > maxPayload) {
                this.connected = false;
                return null;
            }
            if (!this.connected) return null;
            if (type === StateAnchorPublisher.XANC_BUNDLE_DONE) follower.bundleDone = true;
            if (type === StateAnchorPublisher.XANC_FINALIZED && Number(data.form) === 2)
                follower.rootStatus = 'anchored';
            return { type, data };
        }
    };
}

function publisher(maxPayload) {
    const follower = { bundleDone: false, rootStatus: 'signed' };
    const peerManager = limitedPeer(maxPayload, follower);
    const ids = Array.from({ length: 250 }, (_, index) => ({
        match_id: 'match-' + String(index).padStart(5, '0') + '-' + 'x'.repeat(48),
        status: 'finalized'
    }));
    const section = {
        form: 2, cp: CP, batchSeq: 18, rowRoot: ROW_ROOT,
        rowCount: ids.length, matchCount: ids.length, bodyJson: '{}',
        matchIds: ids, callIds: [], rewardIds: [], bridgeIds: [], policyIds: [],
        listIds: [], checkpointIds: [], priceIds: [], tombstoneIds: []
    };
    section.result = Promise.resolve(section);

    const pub = Object.create(StateAnchorPublisher.prototype);
    Object.assign(pub, {
        identity: {
            getPubkeyHex: () => 'a'.repeat(64),
            sign: value => 'sig:' + value
        },
        peerManager,
        _foldArchiveDroppedOversize: 0,
        bundlePublisherOrder: async () => ['a'.repeat(64)],
        standsDownFromBundle: () => false,
        bundleHeldByIntent: async () => false,
        findExistingBundle: async () => null,
        getLiveArchiveIntent: async () => null,
        collectFoldArchive: async () => section,
        armRootArchiveRound: () => {},
        collectBundleAttestation: async () => ({ attested: false, attestSigs: [] }),
        suppressLegacyArchiveLeg: () => {},
        buildBundleWire: () => 'ANCHOR|3|regtest|100',
        sendBundle: async () => ({ txid: TXID }),
        bundleResultTxid: result => result.txid,
        stampBundleSections: async () => true,
        noteOwnArchiveSeq: () => {},
        markArchiveSent: async () => {},
        archiveBackfillIds: () => ({
            matchIds: ids, callIds: [], rewardIds: [], bridgeIds: [], policyIds: [],
            listIds: [], checkpointIds: [], priceIds: [], tombstoneIds: []
        }),
        backfillBatch: async () => {},
        storeAnchoredRootArchive: async () => {},
        settleArchiveIntent: async () => {},
        noteBundlePublished: () => {},
        recordBundleReward: async () => null,
        markOwnArchiveSeqFloorUnknown: () => {}
    });
    return { pub, follower, peerManager };
}

function payloadFixture(atBodyCap) {
    const maxPayload = 1048576;
    const rowCount = 10000;
    const rows = Array.from({ length: rowCount }, (_, index) => ({
        match_id: String(index).padStart(8, '0'), status: 'finalized'
    }));
    const body = { v: 1, network: 'regtest', batch_seq: 18, matches: rows, padding: '' };
    let bodyJson = JSON.stringify(body);
    if(atBodyCap){
        body.padding = 'x'.repeat(ARCHIVE_MAX_JSON_BYTES - Buffer.byteLength(bodyJson));
        bodyJson = JSON.stringify(body);
        expect(Buffer.byteLength(bodyJson)).to.equal(ARCHIVE_MAX_JSON_BYTES);
    }
    const frames = [];
    const peerManager = {
        config: { P2P_MAX_PAYLOAD: maxPayload },
        broadcast(type, data) { frames.push({ type, bytes: wireBytes(type, data), data }); },
        sendToPeer(_peer, type, data) {
            frames.push({ type, bytes: wireBytes(type, data), data });
            return true;
        }
    };
    const identity = { getPubkeyHex: () => 'a'.repeat(64), sign: () => 'b'.repeat(128) };
    const pub = Object.create(StateAnchorPublisher.prototype);
    Object.assign(pub, { identity, peerManager });
    return { maxPayload, rowCount, rows, bodyJson, frames, peerManager, identity, pub };
}

function announcePayloadFrames(state) {
    const { pub, rows, rowCount, bodyJson, frames, identity, peerManager } = state;
    pub.announceBundleDone([{ chain: 'BTC', block_index: 100, checkpoint_seq: 4 }],
        'regtest', 100, TXID);
    pub.announceArchiveFinalized({ form: 2, cp: CP, batchSeq: 18, rowRoot: ROW_ROOT,
        rowCount, matchCount: rowCount }, TXID, { matchIds: rows, callIds: [], rewardIds: [] });
    pub.reannounceLatestOwnAnchor('reconnected-peer');
    const round = {
        form: 2, cp: CP, batchSeq: 18, rowRoot: ROW_ROOT,
        rowCount, matchCount: rowCount, wrapperSectionIndex: 0,
        signatures: [], validators: [], bodyJson, canonical: 'canonical', done: false
    };
    const roundOwner = Object.assign({ identity, peerManager,
        archiveFoldSubdeadlineMs: 60000, roundTimeoutMs: 60000 }, rootRound);
    roundOwner.checkRootArchiveQuorum = () => {};
    roundOwner.armRootArchiveRound(round, { network: 'regtest', snapshot_block: 100 });
    clearTimeout(round.timer);
    expect(frames.find(frame => frame.type === StateAnchorPublisher.XANCROOT_SIGN_REQ).data)
        .not.to.have.property('archive_b64');
}

async function requestPayloadPages(state) {
    const { peerManager, rowCount, bodyJson, frames } = state;
    const pageOwner = { peerManager, db: { getAnchorRootBatch: async () => [{
        author: 'a'.repeat(64), batch_seq: 18, row_count: rowCount,
        match_count: rowCount, body_json: bodyJson
    }] } };
    let cursor = 0;
    do {
        const requestData = { network: 'regtest', row_root: ROW_ROOT, cursor };
        frames.push({ type: StateAnchorPublisher.XANCROWS_REQ,
            bytes: wireBytes(StateAnchorPublisher.XANCROWS_REQ, requestData), data: requestData });
        await rootStore.handleRowsReq.call(pageOwner, { sender: 'peer', data: requestData });
        const page = frames[frames.length - 1].data;
        cursor = page.next_cursor;
        if(page.done) break;
    } while(cursor < Buffer.byteLength(bodyJson));
}

async function mirrorPayload(state) {
    const { rowCount, bodyJson, frames } = state;
    const mirrored = [];
    await rootMirror.broadcastAnchoredRootBatch.call({
        hub: { hubDbBroadcaster: { subscribers: new Set([1]), getSubscriberCountFor: () => 1,
            broadcastRow: value => mirrored.push(value) } },
        db: { getAnchorRootBatchAnchored: async () => [{
            id: 1, network: 'regtest', row_root: ROW_ROOT, author: 'a'.repeat(64),
            batch_seq: 18, row_count: rowCount, match_count: rowCount,
            body_json: bodyJson, status: 'anchored', anchor_txid: TXID,
            doge_block: 90, created_at: '2026-01-01', updated_at: '2026-01-01'
        }] }
    }, 'regtest', ROW_ROOT, true);
    expect(mirrored).to.have.lengthOf(1);
    frames.push({ type: 'ROOT_MIRROR', bytes: Buffer.byteLength(JSON.stringify(mirrored[0])) });
}

function expectPayloadBounds(state, atBodyCap) {
    const { frames, maxPayload } = state;
    if(process.env.REPORT_FRAME_SIZES === '1'){
        const sizes = {};
        for(const frame of frames){
            if(!sizes[frame.type]) sizes[frame.type] = [];
            sizes[frame.type].push(frame.bytes);
        }
        process.stdout.write('FRAME_SIZES_' + (atBodyCap ? '8MIB' : '10000') + '=' +
            JSON.stringify(sizes) + '\n');
    }
    expect(frames.filter(frame => frame.type !== 'ROOT_MIRROR')
        .every(frame => frame.bytes <= Math.min(maxPayload, 256 * 1024)),
    JSON.stringify(frames.map(frame => [frame.type, frame.bytes]))).to.equal(true);
}

describe('form-2 publish payload limit', function () {
    it('keeps BUNDLE_DONE and root settlement deliverable when row ids exceed the peer limit', async function () {
        const maxPayload = 2048;
        const { pub, follower, peerManager } = publisher(maxPayload);
        const group = [{ chain: 'BTC', network: 'regtest', block_index: 100,
            checkpoint_seq: 4, snapshot_block: 100 }];

        await pub.publishBundle({}, 'regtest', group, 100, false, [], { rows: 0 }, { active: true });

        expect(follower.bundleDone).to.equal(true);
        expect(follower.rootStatus).to.equal('anchored');
        expect(peerManager.frames.every(frame => frame.bytes <= maxPayload)).to.equal(true);
    });

    for (const atBodyCap of [false, true]) {
        const caseName = atBodyCap ? 'the 8 MiB body cap' : '10,000 rows';
        it('keeps every form-2 publish, replay and row frame bounded at ' + caseName, async function () {
            this.timeout(10000);
            const state = payloadFixture(atBodyCap);
            announcePayloadFrames(state);
            await requestPayloadPages(state);
            await mirrorPayload(state);
            expectPayloadBounds(state, atBodyCap);
        });
    }
});

describe('form-2 publish payload limit', function () {
    it('re-announces the latest own bundle and root finalization to a reconnected peer', function () {
        const sent = [];
        const pub = Object.create(StateAnchorPublisher.prototype);
        pub.peerManager = {
            broadcast: () => {},
            sendToPeer: (peer, type, data) => sent.push({ peer, type, data }),
            peerSettledRootSeq: () => 17
        };
        pub.identity = { getPubkeyHex: () => 'a'.repeat(64), sign: () => 'b'.repeat(128) };
        pub.announceBundleDone([{ chain: 'BTC', block_index: 100, checkpoint_seq: 4 }],
            'regtest', 100, TXID);
        pub.announceArchiveFinalized({ form: 2, cp: CP, batchSeq: 18, rowRoot: ROW_ROOT,
            rowCount: 10, matchCount: 10 }, TXID,
        { matchIds: [], callIds: [], rewardIds: [] });

        pub.reannounceLatestOwnAnchor('peer-1');
        expect(sent.map(item => item.type)).to.deep.equal([
            StateAnchorPublisher.XANC_BUNDLE_DONE, StateAnchorPublisher.XANC_FINALIZED
        ]);
        expect(sent.every(item => item.peer === 'peer-1')).to.equal(true);
    });

    it('rebuilds the latest root finalization from durable state after publisher restart', async function () {
        const sent = [];
        const pub = Object.create(StateAnchorPublisher.prototype);
        Object.assign(pub, {
            peerManager: {
                sendToPeer: (peer, type, data) => sent.push({ peer, type, data }),
                peerSettledRootSeq: () => 17
            },
            identity: { getPubkeyHex: () => 'a'.repeat(64), sign: () => 'b'.repeat(128) },
            _lastOwnBundleDone: null, _lastOwnRootFinalized: null,
            db: {
                findAnchorRootBatchesAnchoredByAuthorAfter: async () => [{
                    network: 'regtest', row_root: ROW_ROOT, author: 'a'.repeat(64),
                    batch_seq: 18, row_count: 10000, match_count: 6327,
                    status: 'anchored', anchor_txid: TXID
                }],
                findAnchorWrapperCheckpointsByTxids: async () => [Object.assign({ anchor_txid: TXID }, CP)]
            }
        });

        await pub.reannounceLatestOwnAnchor('peer-after-restart');
        expect(sent).to.have.lengthOf(1);
        expect(sent[0]).to.include({ peer: 'peer-after-restart', type: StateAnchorPublisher.XANC_FINALIZED });
        expect(sent[0].data).to.include({
            form: 2, batch_seq: 18, row_root: ROW_ROOT, row_count: 10000,
            match_count: 6327, txid: TXID
        });
        expect(sent[0].data.checkpoint).to.deep.equal(CP);
        expect(wireBytes(sent[0].type, sent[0].data)).to.be.lessThan(1048576);
    });
});
