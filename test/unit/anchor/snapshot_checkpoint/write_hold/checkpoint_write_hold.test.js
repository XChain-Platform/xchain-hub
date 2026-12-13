'use strict';

// Copyright (c) 2025-2026 Dankest, LLC
// Based on XChain Platform by Dankest, LLC - https://dankest.llc
//
// SPDX-License-Identifier: AGPL-3.0-or-later

// CHECKPOINT_ENABLED=false holds a hub's writes: it still stores every snapshot checkpoint
// its peers finalize, but it leads, signs, co-signs and sends nothing. A hub outside the
// signer set declines every sign request as not_member whatever the flag says.

const EventEmitter = require('events');
const sinon = require('sinon');
const { expect } = require('chai');
const StateCheckpointEngine = require('../../../../../src/anchor/checkpoint_engine.js');
const SnapshotCheckpointEngine = require('../../../../../src/anchor/snapshot_checkpoint/engine.js');
const ValidatorIdentity = require('../../../../../src/validators/identity.js');
const { snapshotCheckpointBlock } = require(
    '../../../../../src/consensus/snapshot_checkpoint/canonical.js');
const { buildSnapshotMesh } = require('../support/snapshot_mesh.js');

const SNAPSHOT_BLOCK = 406;

async function flush(count = 24) {
    for (let i = 0; i < count; i++)
        await new Promise(resolve => setImmediate(resolve));
}

// Every send and signature a hub could make, counted.
function watch(node) {
    const peerManager = node.stateCheckpoints.peerManager;
    peerManager.sendToPeer = sinon.spy();
    return {
        broadcast: sinon.spy(peerManager, 'broadcast'),
        sendToPeer: peerManager.sendToPeer,
        sign: sinon.spy(node.identity, 'sign'),
    };
}

function expectSilent(spies) {
    expect(spies.broadcast.callCount, 'broadcasts').to.equal(0);
    expect(spies.sendToPeer.callCount, 'direct sends').to.equal(0);
    expect(spies.sign.callCount, 'signatures').to.equal(0);
}

// held: hubs started with CHECKPOINT_ENABLED=false. Their state checkpoint engine never
// starts, so it never subscribes to the peer manager; every other hub's engine does.
async function startMesh(options, held = []) {
    const mesh = buildSnapshotMesh(options);
    for (const node of mesh.nodes.concat(mesh.observers)) {
        const source = node.stateCheckpoints;
        source.handleMessage = () => {};
        if (held.includes(node.index)) source.enabled = false;
        else source.peerManager.on('message', envelope => source.handleMessage(envelope));
        node.spies = watch(node);
        node.engine = new SnapshotCheckpointEngine(source);
        node.db.seedSnapshots([SNAPSHOT_BLOCK]);
    }
    for (const node of mesh.nodes.concat(mesh.observers)) await node.engine.start();
    return mesh;
}

async function stopMesh(mesh) {
    for (const node of mesh.nodes.concat(mesh.observers)) await node.engine.stop();
}

function rowAt(node, mesh) {
    return node.db.getSnapshotCheckpoint(
        'BTC', mesh.network, snapshotCheckpointBlock(SNAPSHOT_BLOCK, mesh.network));
}

function signers(row) {
    return JSON.parse(row.validator_signatures).map(signature => signature.pubkey);
}

async function storesWithoutSigningWhenHeld() {
    const blockIndex = snapshotCheckpointBlock(SNAPSHOT_BLOCK, 'regtest');
    const probe = buildSnapshotMesh({ n: 4 });
    const heldIndex = probe.nodes.find(node => node !== probe.leaderAt(blockIndex)).index;
    const mesh = await startMesh({ n: 4, timeoutMs: 40 }, [heldIndex]);
    const held = mesh.nodes[heldIndex];
    try {
        await mesh.leaderAt(blockIndex).engine.tick();
        await flush();

        const reference = await rowAt(mesh.leaderAt(blockIndex), mesh);
        expect(reference, 'the round finalizes without the held hub').to.be.an('object');
        expect(await rowAt(held, mesh)).to.deep.equal(reference);
        expect(signers(reference)).to.not.include(held.pubkey);
        expect(held.engine.getStats().cosign_declines).to.deep.equal({ checkpoint_disabled: 1 });
        expectSilent(held.spies);
    } finally {
        await stopMesh(mesh);
    }
}

async function declinesToLeadWhenHeld() {
    const blockIndex = snapshotCheckpointBlock(SNAPSHOT_BLOCK, 'regtest');
    const probe = buildSnapshotMesh({ n: 4 });
    const leaderIndex = probe.leaderAt(blockIndex).index;
    const mesh = await startMesh({ n: 4, timeoutMs: 40 }, [leaderIndex]);
    const held = mesh.nodes[leaderIndex];
    try {
        for (let tick = 0; tick < 3; tick++) {
            await held.engine.tick();
            await flush();
        }
        expect(await rowAt(held, mesh)).to.equal(null);
        expect(held.engine.snapshotRounds.size).to.equal(0);
        expect(held.engine.getStats().leader_skips.checkpoint_disabled).to.equal(3);

        // A round started past the due scan is refused too.
        const row = await held.stateCheckpoints.indexerCall(
            'BTC', 'getblockhashes', { block_index: blockIndex });
        await held.engine.leadRound(Object.assign({ chain: 'BTC', network: mesh.network }, row),
            mesh.validators, SNAPSHOT_BLOCK);
        expect(held.engine.snapshotRounds.size).to.equal(0);
        expect(mesh.sent).to.deep.equal([]);
        expectSilent(held.spies);
    } finally {
        await stopMesh(mesh);
    }
}

async function soleSignerWritesNothingWhenHeld() {
    const mesh = await startMesh({ n: 1, timeoutMs: 40 }, [0]);
    const held = mesh.nodes[0];
    try {
        await held.engine.tick();
        await flush();
        expect(await rowAt(held, mesh)).to.equal(null);
        expect(held.engine.getStats().leader_skips.checkpoint_disabled).to.equal(1);
        expectSilent(held.spies);
    } finally {
        await stopMesh(mesh);
    }
}

async function nonMemberDeclinesAndStores() {
    const mesh = await startMesh({ n: 3, timeoutMs: 40, observers: 1 });
    const observer = mesh.observers[0];
    const blockIndex = snapshotCheckpointBlock(SNAPSHOT_BLOCK, mesh.network);
    try {
        await mesh.leaderAt(blockIndex).engine.tick();
        await flush();

        const reference = await rowAt(mesh.leaderAt(blockIndex), mesh);
        expect(reference).to.be.an('object');
        expect(await rowAt(observer, mesh)).to.deep.equal(reference);
        expect(observer.engine.getStats().cosign_declines).to.deep.equal({ not_member: 1 });
        expectSilent(observer.spies);
    } finally {
        await stopMesh(mesh);
    }
}

async function memberStillCosigns() {
    const blockIndex = snapshotCheckpointBlock(SNAPSHOT_BLOCK, 'regtest');
    const mesh = await startMesh({ n: 4, timeoutMs: 40 });
    const leader = mesh.leaderAt(blockIndex);
    try {
        await leader.engine.tick();
        await flush();
        for (const node of mesh.nodes.filter(candidate => candidate !== leader)) {
            const replies = node.spies.broadcast.getCalls()
                .filter(call => call.args[0] === 'XSNP_SIGN');
            expect(replies, 'replies from hub ' + node.index).to.have.length(1);
            expect(node.engine.getStats().cosign_declines_total).to.equal(0);
        }
    } finally {
        await stopMesh(mesh);
    }
}

describe('snapshot checkpoint write hold', function () {
    afterEach(function () {
        sinon.restore();
    });

    it('stores a finalized checkpoint and answers no sign request with checkpointing off',
        storesWithoutSigningWhenHeld);
    it('declines to lead its own slot with checkpointing off', declinesToLeadWhenHeld);
    it('writes no sole-signer checkpoint with checkpointing off',
        soleSignerWritesNothingWhenHeld);
    it('declines a sign request as not_member outside the signer set and still stores',
        nonMemberDeclinesAndStores);
    it('co-signs as before with checkpointing on inside the signer set', memberStillCosigns);
});

// The real state checkpoint engine and a real event emitter: with the flag off that engine
// never subscribes, and with it on both engines listen, so each peer message must reach the
// snapshot engine exactly once either way.
async function realEngines(flag) {
    const saved = Object.prototype.hasOwnProperty.call(process.env, 'CHECKPOINT_ENABLED')
        ? process.env.CHECKPOINT_ENABLED : undefined;
    delete process.env.CHECKPOINT_ENABLED;
    const peerManager = new EventEmitter();
    peerManager.broadcast = sinon.spy();
    peerManager.sendToPeer = sinon.spy();
    const identity = new ValidatorIdentity('11'.repeat(32));
    const hub = {
        db: new Proxy({}, { get: () => async () => null }),
        network: 'regtest',
        p2pConfig: { CHECKPOINT_ENABLED: flag },
        getPeerManager: () => peerManager,
        getIdentity: () => identity,
        resolveIndexerUrl: async () => null,
    };
    const state = new StateCheckpointEngine(hub);
    state.indexerCall = async () => { throw new Error('no indexer in this test'); };
    await state.start();
    const snapshot = new SnapshotCheckpointEngine(state);
    const resolved = [];
    snapshot.resolveValidators = async block => { resolved.push(block); return []; };
    await snapshot.start();
    const restore = async () => {
        await snapshot.stop();
        await state.stop();
        if (saved !== undefined) process.env.CHECKPOINT_ENABLED = saved;
    };
    return { peerManager, state, snapshot, resolved, restore };
}

function finalizedEnvelope(snapshotBlock) {
    return {
        type: 'XSNP_FINALIZED',
        sender: 'aa'.repeat(32),
        data: { snapshot_block: snapshotBlock, cp: { chain: 'BTC', network: 'regtest', block_index: 1 } },
    };
}

describe('snapshot checkpoint peer intake with the state checkpoint engine', function () {
    beforeEach(function () {
        for (const level of ['info', 'warn', 'error']) sinon.stub(console, level);
    });

    afterEach(function () {
        sinon.restore();
    });

    it('receives each finalize message once with checkpointing off and sends nothing',
        async function () {
            const h = await realEngines('false');
            try {
                expect(h.state.enabled).to.equal(false);
                h.peerManager.emit('message', finalizedEnvelope(100));
                h.peerManager.emit('message', {
                    type: 'XSNP_SIGN_REQ', sender: 'aa'.repeat(32),
                    data: { snapshot_block: 101, cp: { block_index: 1 }, pubkey: 'aa'.repeat(32) },
                });
                await flush();
                expect(h.resolved).to.deep.equal([100]);
                expect(h.snapshot.getStats().cosign_declines).to.deep.equal({ checkpoint_disabled: 1 });
                expect(h.peerManager.broadcast.callCount).to.equal(0);
                expect(h.peerManager.sendToPeer.callCount).to.equal(0);
            } finally {
                await h.restore();
            }
            expect(h.peerManager.listenerCount('message')).to.equal(0);
        });

    it('receives each finalize message once with checkpointing on', async function () {
        const h = await realEngines('true');
        try {
            expect(h.state.enabled).to.equal(true);
            h.peerManager.emit('message', finalizedEnvelope(100));
            await flush();
            expect(h.resolved).to.deep.equal([100]);
        } finally {
            await h.restore();
        }
        expect(h.peerManager.listenerCount('message')).to.equal(0);
    });
});
