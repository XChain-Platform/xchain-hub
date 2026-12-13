'use strict';

// Copyright (c) 2025-2026 Dankest, LLC
// Based on XChain Platform by Dankest, LLC - https://dankest.llc
//
// SPDX-License-Identifier: AGPL-3.0-or-later

// A hub outside the signer set stores a snapshot checkpoint only from the one finalize
// broadcast its round leader sends. A hub that missed it fetches the checkpoint from a
// signer-set peer's feed and stores it only after the same checks the broadcast gets.

const http = require('http');
const express = require('express');
const sinon = require('sinon');
const { expect } = require('chai');
const SnapshotCheckpointEngine = require('../../../../../src/anchor/snapshot_checkpoint/engine.js');
const { mountSnapshotRoutes } = require('../../../../../src/api/rest/hub_db_snapshot.js');
const {
    snapshotCheckpointBlock, snapshotCheckpointCanonical,
} = require('../../../../../src/consensus/snapshot_checkpoint/canonical.js');
const { buildSnapshotMesh } = require('../support/snapshot_mesh.js');

const SNAPSHOT_BLOCK = 406;
const CAPABILITY = 'oracle_publish';
const hex = digit => String(digit).repeat(64);

async function flush(count = 24) {
    for (let i = 0; i < count; i++)
        await new Promise(resolve => setImmediate(resolve));
}

function listen(app) {
    return new Promise(resolve => {
        const server = app.listen(0, '127.0.0.1', () => resolve(server));
    });
}

function get(server, path) {
    return new Promise((resolve, reject) => {
        const req = http.request({
            host: '127.0.0.1', port: server.address().port, method: 'GET', path,
        }, res => {
            let text = '';
            res.on('data', chunk => { text += chunk; });
            res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(text) }));
        });
        req.on('error', reject);
        req.end();
    });
}

// A hub's /hub-db/snapshot routes, open (no feed key), counting the requests it answers.
async function serveFeed(node) {
    const app = express();
    const hits = [];
    app.use((req, res, next) => { hits.push(req.path); next(); });
    node.hub.p2pConfig.CAPABILITIES = { [CAPABILITY]: { MIN_STAKE: '1' } };
    node.hub.resolveIndexerUrl = async () => 'http://btc-indexer.test';
    node.hub.btcIndexerHeaders = () => ({ 'Content-Type': 'application/json' });
    mountSnapshotRoutes(app, {
        hub: node.hub,
        axios: { post: async () => ({ data: { result: { root: hex('d'), leaves: [] } } }) },
        p2pConfig: node.hub.p2pConfig,
        HUB_NETWORK: 'regtest', HUB_API_KEY: '', HUB_API_KEY_PREVIOUS: '', HUB_FEED_API_KEY: '',
        logger: { error() {}, warn() {}, info() {} },
        bigIntReplacer: (key, value) => value,
    });
    const server = await listen(app);
    return { node, server, hits, url: 'http://127.0.0.1:' + server.address().port };
}

// The observer's open P2P sessions to signer-set hubs, each with its feed URL.
function linkPeers(observer, feeds) {
    const pm = observer.stateCheckpoints.peerManager;
    pm.peers = new Map();
    pm.validatorPubkeys = new Map();
    pm.effectiveSignerSet = new Set();
    for (const feed of feeds) {
        pm.peers.set(feed.url, {
            state: 'open', validatorAddr: feed.url, feedUrl: feed.url,
            signing_pubkey: feed.node.pubkey,
        });
        pm.validatorPubkeys.set(feed.url, feed.node.pubkey);
        pm.effectiveSignerSet.add(feed.node.pubkey);
    }
}

async function startMesh(options = {}) {
    const mesh = buildSnapshotMesh({ n: 3, timeoutMs: 40, observers: 1 });
    for (const node of mesh.nodes.concat(mesh.observers)) {
        node.stateCheckpoints.handleMessage = () => {};
        // CHECKPOINT_ENABLED=false: the state checkpoint engine never starts or subscribes.
        if (options.heldObserver && node === mesh.observers[0])
            node.stateCheckpoints.enabled = false;
        else node.stateCheckpoints.peerManager.on('message', envelope =>
            node.stateCheckpoints.handleMessage(envelope));
        node.engine = new SnapshotCheckpointEngine(node.stateCheckpoints);
        node.db.seedSnapshots([SNAPSHOT_BLOCK]);
    }
    const observer = mesh.observers[0];
    observer.db.seedSnapshots((options.observerSnapshots || []).concat([SNAPSHOT_BLOCK]));
    for (const node of mesh.nodes.concat(mesh.observers)) await node.engine.start();
    mesh.feeds = [];
    for (const node of mesh.nodes) mesh.feeds.push(await serveFeed(node));
    mesh.observerFeed = await serveFeed(observer);
    return mesh;
}

async function stopMesh(mesh) {
    for (const node of mesh.nodes.concat(mesh.observers)) await node.engine.stop();
    for (const feed of mesh.feeds.concat([mesh.observerFeed]))
        await new Promise(resolve => feed.server.close(resolve));
}

// Every validator ticks until the round for SNAPSHOT_BLOCK finalizes; the observer is cut off.
async function finalizeWithoutObserver(mesh) {
    const observer = mesh.observers[0];
    mesh.drop = (envelope, from, to) => to === observer;
    const blockIndex = snapshotCheckpointBlock(SNAPSHOT_BLOCK, mesh.network);
    mesh.setTip(blockIndex + mesh.confirmations + 1);
    for (let round = 0; round < 3; round++) {
        for (const node of mesh.nodes) {
            await node.engine.tick();
            await flush();
        }
    }
    const rows = await Promise.all(mesh.nodes.map(node =>
        node.db.getSnapshotCheckpoint('BTC', mesh.network, blockIndex)));
    expect(rows.every(Boolean), 'every validator holds the checkpoint').to.equal(true);
    expect(await observer.db.getSnapshotCheckpoint('BTC', mesh.network, blockIndex)).to.equal(null);
    mesh.drop = null;
    return blockIndex;
}

function proofPath() {
    return '/hub-db/snapshot/capability_snapshot_proof?snapshot_block=' + SNAPSHOT_BLOCK +
        '&capability=' + CAPABILITY + '&pubkeys=' + hex('a');
}

// A checkpoint row for blockIndex signed by the given identities over the given payload.
function signedRow(mesh, blockIndex, signers, payload = {}) {
    const cp = Object.assign({
        chain: 'BTC', network: mesh.network, block_index: blockIndex,
    }, payload);
    if (!cp.block_hash) {
        const honest = mesh.nodes[0].stateCheckpoints;
        return honest.indexerCall('BTC', 'getblockhashes', { block_index: blockIndex })
            .then(row => signedRow(mesh, blockIndex, signers, {
                block_hash: row.block_hash, state_root: row.state_root,
                state_root_version: row.state_root_version,
            }));
    }
    const canonical = snapshotCheckpointCanonical(cp);
    const signatures = signers.map(node => ({
        pubkey: node.pubkey, sig: node.identity.sign(canonical),
    })).sort((left, right) => left.pubkey.localeCompare(right.pubkey));
    return Promise.resolve(Object.assign({}, cp, { validator_signatures: JSON.stringify(signatures) }));
}

function catchupHits(feed) {
    return feed.hits.filter(path => path === '/hub-db/snapshot/snapshot_checkpoints').length;
}

let clock;

async function deliversMissedCheckpoint(options = {}) {
    // Thirty older sets no hub ever checkpointed sit ahead of the missed one.
    const older = Array.from({ length: 30 }, (_, index) => 100 + index * 6);
    const mesh = await startMesh(Object.assign({ observerSnapshots: older }, options));
    const observer = mesh.observers[0];
    const broadcast = sinon.spy(observer.stateCheckpoints.peerManager, 'broadcast');
    try {
        const blockIndex = await finalizeWithoutObserver(mesh);
        expect((await get(mesh.observerFeed.server, proofPath())).status).to.equal(404);

        linkPeers(observer, mesh.feeds);
        for (let tick = 0; tick < 4; tick++) {
            await observer.engine.tick();
            clock.tick(observer.engine.pollMs);
        }

        const stored = await observer.db.getSnapshotCheckpoint('BTC', mesh.network, blockIndex);
        const reference = await mesh.nodes[0].db.getSnapshotCheckpoint('BTC', mesh.network, blockIndex);
        expect(stored).to.deep.equal(reference);
        const proof = await get(mesh.observerFeed.server, proofPath());
        expect(proof.status).to.equal(200);
        expect(proof.body.checkpoint.block_index).to.equal(blockIndex);
        expect(observer.engine.getStats().peer_catchup.stored).to.equal(1);
        expect(broadcast.callCount).to.equal(0);
    } finally {
        await stopMesh(mesh);
    }
}

async function refusesUnderQuorumThenTakesHonest() {
    const mesh = await startMesh();
    const observer = mesh.observers[0];
    const blockIndex = snapshotCheckpointBlock(SNAPSHOT_BLOCK, mesh.network);
    mesh.setTip(blockIndex + mesh.confirmations + 1);
    try {
        const [liar, honest] = mesh.feeds;
        await liar.node.db.insertSnapshotCheckpoint(await signedRow(mesh, blockIndex, [liar.node]));
        const honestRow = await signedRow(mesh, blockIndex, mesh.nodes);
        await honest.node.db.insertSnapshotCheckpoint(honestRow);
        linkPeers(observer, [liar, honest]);

        await observer.engine.tick();
        expect(catchupHits(liar)).to.equal(1);
        expect(await observer.db.getSnapshotCheckpoint('BTC', mesh.network, blockIndex)).to.equal(null);
        expect(observer.engine.getStats().peer_catchup.refused.below_quorum).to.equal(1);

        for (let tick = 0; tick < 3; tick++) {
            clock.tick(observer.engine.pollMs * 2);
            await observer.engine.tick();
        }
        expect(catchupHits(honest)).to.be.at.least(1);
        expect(await observer.db.getSnapshotCheckpoint('BTC', mesh.network, blockIndex))
            .to.deep.equal(honestRow);
    } finally {
        await stopMesh(mesh);
    }
}

async function refusesForgedPayload() {
    const mesh = await startMesh();
    const observer = mesh.observers[0];
    const blockIndex = snapshotCheckpointBlock(SNAPSHOT_BLOCK, mesh.network);
    mesh.setTip(blockIndex + mesh.confirmations + 1);
    try {
        // Signed by the whole set, but over a block this hub's own BTC indexer does not hold.
        const forged = await signedRow(mesh, blockIndex, mesh.nodes, {
            block_hash: hex('e'), state_root: hex('f'), state_root_version: 1,
        });
        await mesh.feeds[0].node.db.insertSnapshotCheckpoint(forged);
        linkPeers(observer, [mesh.feeds[0]]);

        await observer.engine.tick();

        expect(catchupHits(mesh.feeds[0])).to.equal(1);
        expect(await observer.db.getSnapshotCheckpoint('BTC', mesh.network, blockIndex)).to.equal(null);
        expect(observer.engine.getStats().peer_catchup.refused.local_mismatch).to.equal(1);
        expect((await get(mesh.observerFeed.server, proofPath())).status).to.equal(404);
    } finally {
        await stopMesh(mesh);
    }
}

async function retriesShallowView() {
    const mesh = await startMesh();
    const observer = mesh.observers[0];
    const blockIndex = snapshotCheckpointBlock(SNAPSHOT_BLOCK, mesh.network);
    mesh.setTip(blockIndex + mesh.confirmations + 1);
    try {
        const honestRow = await signedRow(mesh, blockIndex, mesh.nodes);
        await mesh.feeds[0].node.db.insertSnapshotCheckpoint(honestRow);
        linkPeers(observer, [mesh.feeds[0]]);
        // The verify step reads a BTC tip one block short of the checkpoint's burial.
        const heights = observer.hub.resolveBtcCheckpointHeights;
        let shallowViews = 1;
        observer.hub.resolveBtcCheckpointHeights = async () => {
            if (shallowViews > 0 && /buildSnapshotCosignView/.test(new Error().stack)) {
                shallowViews -= 1;
                return { committedHeight: blockIndex + mesh.confirmations - 1,
                    chainHeight: blockIndex + mesh.confirmations - 1 };
            }
            return heights();
        };

        await observer.engine.tick();
        expect(catchupHits(mesh.feeds[0])).to.equal(1);
        expect(await observer.db.getSnapshotCheckpoint('BTC', mesh.network, blockIndex)).to.equal(null);
        expect(observer.engine.getStats().peer_catchup.shallow).to.equal(1);

        clock.tick(observer.engine.pollMs);
        await observer.engine.tick();
        expect(catchupHits(mesh.feeds[0])).to.equal(2);
        expect(await observer.db.getSnapshotCheckpoint('BTC', mesh.network, blockIndex))
            .to.deep.equal(honestRow);
        expect(observer.engine.getStats().peer_catchup.refused).to.deep.equal({});
    } finally {
        await stopMesh(mesh);
    }
}

async function backsOffUnservedBlock() {
    const mesh = await startMesh();
    const observer = mesh.observers[0];
    const blockIndex = snapshotCheckpointBlock(SNAPSHOT_BLOCK, mesh.network);
    mesh.setTip(blockIndex + mesh.confirmations + 1);
    try {
        linkPeers(observer, [mesh.feeds[0]]);
        // No hub holds this checkpoint: asked at 0, again one poll later, then after two more.
        const hits = [];
        for (let tick = 0; tick < 5; tick++) {
            await observer.engine.tick();
            hits.push(catchupHits(mesh.feeds[0]));
            clock.tick(observer.engine.pollMs);
        }
        expect(hits).to.deep.equal([1, 2, 2, 3, 3]);
        expect(observer.engine.getStats().peer_catchup.unserved).to.equal(3);
    } finally {
        await stopMesh(mesh);
    }
}

describe('snapshot checkpoint delivery to a hub that missed the broadcast', function () {
    beforeEach(function () {
        clock = sinon.useFakeTimers({ now: 1700000000000, toFake: ['Date'] });
    });

    afterEach(function () {
        clock.restore();
        sinon.restore();
    });

    it('fetches the missed checkpoint from a signer-set peer and serves the proof',
        () => deliversMissedCheckpoint());
    it('fetches the missed checkpoint with checkpointing off',
        () => deliversMissedCheckpoint({ heldObserver: true }));
    it('refuses an under-quorum checkpoint from one peer and takes the honest one from another',
        refusesUnderQuorumThenTakesHonest);
    it('refuses a quorum-signed checkpoint its own BTC indexer does not match',
        refusesForgedPayload);
    it('retries a checkpoint its BTC view was too shallow to verify instead of refusing it',
        retriesShallowView);
    it('waits a doubling delay before asking again for a block no peer holds',
        backsOffUnservedBlock);
});
