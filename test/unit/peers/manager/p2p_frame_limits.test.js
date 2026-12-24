'use strict';

// Copyright (c) 2025-2026 Dankest, LLC
// SPDX-License-Identifier: AGPL-3.0-or-later

const crypto = require('crypto');
const WebSocket = require('ws');
const sinon = require('sinon');
const { expect } = require('chai');
const ValidatorIdentity = require('../../../../src/validators/identity.js');
const PeerManager = require('../../../../src/peers/manager.js');
const { getLogger } = require('../../../../src/observability');
const { waitUntil } = require('../../../helpers/waitUntil.js');
const { ALL_P2P_MESSAGE_TYPES, attestationSignRequest, maximumFixtures } =
    require('./support/p2p_frame_fixtures.js');

function config(overrides) {
    return Object.assign({
        P2P_VALIDATOR_ADDR: 'ws://fixed-follower:10001',
        P2P_PORT: 0,
        P2P_HOST: '127.0.0.1',
        P2P_MAX_PAYLOAD: 1024 * 1024,
        P2P_MSG_DEDUP_TTL: 60000,
        P2P_HEARTBEAT_INTERVAL: 15000,
        SEED_NODES: [],
        REQUIRE_SIGNATURES: false
    }, overrides || {});
}

function legacyFinalizedFrame(identity, sender) {
    const prices = Array.from({ length: 6873 }, (_, i) => ({
        round_number: i,
        coin_pair: 'BTC/AUD',
        status: 'finalized',
        batch_block_time: 1730000000 + i,
        reference_block: 981282,
        source_action_index: i,
        proof_sha: 'a'.repeat(64)
    }));
    const data = {
        batch_seq: 18,
        txid: 'f'.repeat(64),
        matches: [], calls: [], rewards: [], bridges: [], policies: [], lists: [],
        checkpoints: [], prices, tombstones: [], snapshot_block: 981288,
        sig_pubkey: identity.getPubkeyHex(), sig: 'b'.repeat(128)
    };
    const envelope = {
        id: 'v1:legacy-finalized:' + crypto.randomUUID(),
        type: 'XANC_FINALIZED', sender, timestamp: Date.now(), data,
        sig_pubkey: identity.getPubkeyHex()
    };
    envelope.sig = identity.signEnvelope(envelope);
    return { envelope, serialized: JSON.stringify(envelope) };
}

function listen(server) {
    if (server.address()) return Promise.resolve();
    return new Promise((resolve, reject) => {
        server.once('listening', resolve);
        server.once('error', reject);
    });
}

function closeServer(server) {
    return new Promise(resolve => server.close(resolve));
}

function configureFrameSuite() {
    this.timeout(10000);
    afterEach(function () { sinon.restore(); });
}

async function legacyFrameState() {
    const leaderIdentity = new ValidatorIdentity(
        crypto.createHash('sha256').update('v1.0.10-legacy-leader').digest('hex'));
    const leaderAddr = 'ws://legacy-leader:10001';
    const legacy = legacyFinalizedFrame(leaderIdentity, leaderAddr);
    const legacyBytes = Buffer.byteLength(legacy.serialized, 'utf8');
    expect(legacyBytes, 'production-shaped v1.0.10 frame is oversized').to.be.greaterThan(1024 * 1024);
    expect(legacyBytes).to.be.at.most(PeerManager.P2P_LEGACY_FINALIZED_MAX_BYTES);
    expect(PeerManager.gossipReceiveMaxPayload(config())).to.equal(
        PeerManager.P2P_LEGACY_FINALIZED_MAX_BYTES);
    const leaderServer = new WebSocket.Server({ port: 0, host: '127.0.0.1' });
    await listen(leaderServer);
    const follower = new PeerManager(config({ REQUIRE_SIGNATURES: true, P2P_RECONNECT_BASE: 20 }), {
        setP2pPeer: async () => {}
    });
    follower.setValidatorPubkeys(new Map([[leaderAddr, leaderIdentity.getPubkeyHex()]]));
    const deliveredMessages = [];
    const warnings = sinon.stub(getLogger(), 'warn');
    const received = new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('legacy FINALIZED was not delivered')), 3000);
        follower.on('message', envelope => {
            deliveredMessages.push(envelope);
            if (envelope.type === 'XANC_FINALIZED') { clearTimeout(timer); resolve(envelope); }
        });
    });
    const state = { leaderIdentity, leaderAddr, legacy, leaderServer, follower,
        deliveredMessages, warnings, received, leaderSocket: null, connectionCount: 0, firstClose: null };
    leaderServer.on('connection', ws => {
        state.leaderSocket = ws;
        state.connectionCount++;
        if (state.connectionCount === 1) {
            state.firstClose = new Promise(resolve => ws.once('close', (code, reason) =>
                resolve({ code, reason: reason.toString() })));
            ws.send(legacy.serialized);
            return;
        }
        const heartbeat = { id: 'v1:auth-heartbeat:' + crypto.randomUUID(), type: 'HEARTBEAT',
            sender: leaderAddr, timestamp: Date.now(), data: {}, sig_pubkey: leaderIdentity.getPubkeyHex() };
        heartbeat.sig = leaderIdentity.signEnvelope(heartbeat);
        ws.send(JSON.stringify(heartbeat));
        ws.send(legacy.serialized);
    });
    state.dialAddr = '127.0.0.1:' + leaderServer.address().port;
    return state;
}

async function exerciseLegacyFrame(state) {
    const { follower, dialAddr, received, deliveredMessages, warnings } = state;
    follower.running = true;
    follower.connectToPeer(dialAddr);
    const delivered = await received;
    expect(await state.firstClose).to.deep.equal({ code: 1009, reason: 'frame too large' });
    expect(delivered.type).to.equal('XANC_FINALIZED');
    expect(delivered.data.batch_seq).to.equal(18);
    expect(delivered.data.prices).to.have.lengthOf(6873);
    expect(deliveredMessages.map(message => message.type)).to.deep.equal(['HEARTBEAT', 'XANC_FINALIZED']);
    expect(warnings.getCalls().some(call =>
        String(call.args[0]).includes('unauthenticated socket'))).to.equal(true);
    expect(warnings.getCalls().some(call => String(call.args[0]).includes('Invalid JSON'))).to.equal(false);
    expect(state.connectionCount, 'the old sender can converge after reconnect').to.equal(2);
    expect(follower.peers.get(dialAddr).state, 'authenticated socket survives the legacy frame').to.equal('open');
    follower.knownMsgRateLimit = 2;
    state.leaderSocket.send('x'.repeat(PeerManager.P2P_PREAUTH_MAX_BYTES + 1));
    await waitUntil(() => warnings.getCalls().some(call =>
        String(call.args[0]).includes('Rate limit exceeded')), {
        label: 'oversized established-peer frame to enter the rate bucket'
    });
    const pong = new Promise(resolve => state.leaderSocket.once('pong', resolve));
    state.leaderSocket.ping();
    await pong;
    expect(deliveredMessages, 'rate-limited malformed frame is not parsed').to.have.lengthOf(2);
    expect(follower.peers.get(dialAddr).state, 'rejected frame does not drop the socket').to.equal('open');
}

async function closeLegacyFrameState(state) {
    await state.follower.stop();
    for (const ws of state.leaderServer.clients) ws.close();
    await closeServer(state.leaderServer);
}

function registerOutboundFrameCase() {
    it('keeps new row-root sends at 256 KiB without shrinking established message types', function () {
        expect(new Set(ALL_P2P_MESSAGE_TYPES).size).to.equal(ALL_P2P_MESSAGE_TYPES.length);

        const pm = new PeerManager(config(), { setP2pPeer: async () => {} });
        pm.setIdentity(new ValidatorIdentity(
            crypto.createHash('sha256').update('frame-limit-author').digest('hex')));
        const sink = {
            readyState: WebSocket.OPEN,
            bufferedAmount: 0,
            send: sinon.stub(),
            close: sinon.stub()
        };
        pm.peers.set('ws://sink:10002', {
            ws: sink, state: 'open', inbound: false, validatorAddr: 'ws://sink:10002'
        });
        sinon.stub(getLogger(), 'error');

        for (const type of ALL_P2P_MESSAGE_TYPES) {
            expect(pm.sendToPeer('ws://sink:10002', type, {}), type).to.equal(true);
            const serialized = sink.send.lastCall.args[0];
            expect(Buffer.byteLength(serialized, 'utf8'), type)
                .to.be.at.most(PeerManager.outboundFrameLimit(type, false));
        }

        const aboveRootPage = { payload: 'x'.repeat(PeerManager.P2P_ROOT_SEND_MAX_BYTES) };
        expect(pm.sendToPeer('ws://sink:10002', 'XANCROWS', aboveRootPage)).to.equal(false);
        expect(pm.sendToPeer('ws://sink:10002', 'XATTESTB_SIGN_REQ', aboveRootPage)).to.equal(true);

        const aboveLegacy = { payload: 'x'.repeat(PeerManager.P2P_SEND_MAX_BYTES) };
        expect(pm.sendToPeer('ws://sink:10002', 'XATTESTB_SIGN_REQ', aboveLegacy)).to.equal(false);

        for (const [type, data] of maximumFixtures()) {
            const authored = pm.buildEnvelope(type, data);
            const authoredBytes = Buffer.byteLength(JSON.stringify(authored), 'utf8');
            expect(authoredBytes, type + ' authored size').to.be.at.most(PeerManager.P2P_SEND_MAX_BYTES);

            const before = sink.send.callCount;
            pm.relay(authored, { readyState: WebSocket.OPEN });
            const relayedLimit = PeerManager.outboundFrameLimit(type, true, config());
            if (authoredBytes > relayedLimit) {
                expect(sink.send.callCount, type + ' oversized relay refused').to.equal(before);
                continue;
            }
            expect(sink.send.callCount, type + ' relay sent').to.equal(before + 1);
            const relayed = JSON.parse(sink.send.lastCall.args[0]);
            const relayedBytes = Buffer.byteLength(JSON.stringify(relayed), 'utf8');
            expect(relayedBytes, type + ' relayed size').to.be.at.most(PeerManager.P2P_SEND_MAX_BYTES);
            if ((authoredBytes * 2) > PeerManager.P2P_SEND_MAX_BYTES) {
                expect(relayed.relay_auth.data).to.have.property('data_sha256').with.lengthOf(64);
                expect(relayed.relay_auth.data).not.to.have.property('data');
            }
        }

        const small = pm.buildEnvelope('HEARTBEAT', { version: '1.0.10' });
        pm.relay(small, { readyState: WebSocket.OPEN });
        expect(JSON.parse(sink.send.lastCall.args[0]).relay_auth.data.data)
            .to.deep.equal(small.data);
    });
}

describe('P2P frame limits', function () {
    configureFrameSuite.call(this);
    registerOutboundFrameCase();

    it('never sends above a smaller configured transport ceiling', function () {
        const maxPayload = 64 * 1024;
        const pm = new PeerManager(config({ P2P_MAX_PAYLOAD: maxPayload }), {});
        pm.setIdentity(new ValidatorIdentity(
            crypto.createHash('sha256').update('small-transport-author').digest('hex')));
        const sink = {
            readyState: WebSocket.OPEN, bufferedAmount: 0,
            send: sinon.stub(), close: sinon.stub()
        };
        pm.peers.set('sink', { ws: sink, state: 'open', validatorAddr: 'sink' });
        sinon.stub(getLogger(), 'error');

        expect(pm.sendToPeer('sink', 'XNODE_ANSWER', { payload: 'x'.repeat(maxPayload) }))
            .to.equal(false);
        expect(pm.sendToPeer('sink', 'XNODE_ANSWER', { payload: 'x'.repeat(1024) }))
            .to.equal(true);

        const relayed = pm.buildEnvelope('XNODE_ANSWER', { payload: 'x'.repeat(maxPayload) });
        pm.relay(relayed, { readyState: WebSocket.OPEN });
        expect(sink.send.getCalls().every(call =>
            Buffer.byteLength(call.args[0], 'utf8') <= maxPayload)).to.equal(true);
    });
});

describe('P2P frame limits', function () {
    configureFrameSuite.call(this);
    it('does not authenticate a socket with a replayed verified member envelope', function () {
        const memberAddr = 'ws://member:10001';
        const identity = new ValidatorIdentity(
            crypto.createHash('sha256').update('replayed-member').digest('hex'));
        const pm = new PeerManager(config({ REQUIRE_SIGNATURES: true }), {});
        pm.setValidatorPubkeys(new Map([[memberAddr, identity.getPubkeyHex()]]));
        pm.peers.set(memberAddr, {
            state: 'open', inbound: false, validatorAddr: memberAddr
        });
        const envelope = {
            id: 'v1:replayed-member:' + crypto.randomUUID(), type: 'HEARTBEAT',
            sender: memberAddr, timestamp: Date.now(), data: {},
            sig_pubkey: identity.getPubkeyHex()
        };
        envelope.sig = identity.signEnvelope(envelope);
        pm.addToDedup(envelope.id);
        const ws = {
            _p2pAuthenticated: false, _peerAddr: memberAddr, _remoteIp: '127.0.0.1',
            close: sinon.stub()
        };

        pm.handleInbound(ws, JSON.stringify(envelope), memberAddr);
        expect(ws._p2pAuthenticated).to.equal(false);
    });
});

describe('P2P frame limits', function () {
    configureFrameSuite.call(this);
    it('verifies the compact authenticator used by a formerly impossible large relay', function () {
        const sourceAddr = 'ws://source:10001';
        const relayAddr = 'ws://relay:10001';
        const sourceIdentity = new ValidatorIdentity(
            crypto.createHash('sha256').update('large-relay-source').digest('hex'));
        const relayIdentity = new ValidatorIdentity(
            crypto.createHash('sha256').update('large-relay-hop').digest('hex'));
        const relay = new PeerManager(config({ P2P_VALIDATOR_ADDR: relayAddr }), {});
        relay.setIdentity(relayIdentity);
        const sink = {
            readyState: WebSocket.OPEN, bufferedAmount: 0,
            send: sinon.stub(), close: sinon.stub()
        };
        relay.peers.set('receiver', { ws: sink, state: 'open' });

        const envelope = {
            id: 'v1:large-relay:' + crypto.randomUUID(), type: 'XATTESTB_SIGN_REQ',
            sender: sourceAddr, timestamp: Date.now(), data: attestationSignRequest(),
            sig_pubkey: sourceIdentity.getPubkeyHex()
        };
        envelope.sig = sourceIdentity.signEnvelope(envelope);
        relay.relay(envelope, { readyState: WebSocket.OPEN });
        const serialized = sink.send.lastCall.args[0];
        expect(JSON.parse(serialized).relay_auth.data).to.have.property('data_sha256');

        const receiver = new PeerManager(config({ P2P_VALIDATOR_ADDR: 'ws://receiver:10001',
            REQUIRE_SIGNATURES: true }), { setP2pPeer: async () => {} });
        receiver.setValidatorPubkeys(new Map([
            [sourceAddr, sourceIdentity.getPubkeyHex()],
            [relayAddr, relayIdentity.getPubkeyHex()]
        ]));
        receiver.peers.set(relayAddr, {
            ws: null, state: 'open', inbound: false, validatorAddr: relayAddr
        });
        const delivered = [];
        receiver.on('message', message => delivered.push(message));
        receiver.handleInbound({
            _p2pAuthenticated: true, _peerAddr: relayAddr, _remoteIp: '127.0.0.1', close: sinon.stub()
        }, serialized, relayAddr);
        expect(delivered).to.have.lengthOf(1);
        expect(delivered[0].data.rows).to.have.lengthOf(60);
    });
});

describe('P2P frame limits', function () {
    configureFrameSuite.call(this);
    it('parses a large legacy FINALIZED only after the socket authenticates and rate-counts it', async function () {
        const state = await legacyFrameState();
        try {
            await exerciseLegacyFrame(state);
        } finally {
            await closeLegacyFrameState(state);
        }
    });
});
