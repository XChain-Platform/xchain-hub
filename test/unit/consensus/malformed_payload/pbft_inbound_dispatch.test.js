'use strict';

// Copyright © 2025–2026 Dankest, LLC
// Based on XChain Platform by Dankest, LLC – https://dankest.llc
//
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// This file is part of XChain Platform. Licensed under the GNU Affero
// General Public License v3.0 or later; see LICENSE.md. A commercial
// license (without AGPL source-disclosure terms) is available -
// contact legal@dankest.llc.

// A correctly signed config-PBFT vote whose `data` is null or absent passes
// transport auth, so it reaches the synchronous handlers. Each case here
// delivers such a frame through the real inbound path (socket 'message' event,
// PeerManager.handleInbound, signature check, the 'message' fan-out, and
// Consensus.handleMessage), and routes any throw that escapes it to the real
// crash handler with process.exit stubbed, exactly as the event loop would.

const sinon             = require('sinon');
const { expect }        = require('chai');
const EventEmitter      = require('events');
const Consensus         = require('../../../../src/consensus/pbft');
const PeerManager       = require('../../../../src/peers/manager');
const ValidatorIdentity = require('../../../../src/validators/identity');
const diagnostics       = require('../../../../src/consensus/diagnostics');
const observability     = require('../../../../src/observability');
const { createMockHub, DB_METHODS } = require('../../../helpers/mockHub');

const PEER = 'ws://peer:10001';

// Per-test state, rebuilt in beforeEach.
const t = {};

// The same handler src/api.js installs at boot, captured and detached at once
// so it never sees mocha's own uncaught errors.
function captureCrashHandler() {
    const before = new Set(process.listeners('uncaughtException'));
    const beforeRej = new Set(process.listeners('unhandledRejection'));
    diagnostics.installCrashHandlers({ service: 'xchain-hub' });
    const added = process.listeners('uncaughtException').find(l => !before.has(l));
    process.removeListener('uncaughtException', added);
    for (const l of process.listeners('unhandledRejection')) {
        if (!beforeRej.has(l)) process.removeListener('unhandledRejection', l);
    }
    return added;
}

function signed(type, data, { omitData = false } = {}) {
    const env = { id: 'nd-' + (++t.msgSeq), type, sender: PEER, timestamp: Date.now() };
    if (!omitData) env.data = data;
    env.sig_pubkey = t.peerKey.getPubkeyHex();
    env.sig = t.peerKey.signEnvelope(env);
    return JSON.stringify(env);
}

// A socket 'message' listener throwing is an uncaughtException in production.
function deliver(raw) {
    try { t.ws.emit('message', raw); }
    catch (err) { t.crashHandler(err); }
}

function drops(reason, phase) {
    return t.sink.lines.filter(l => l.includes('PBFT_DROP') &&
        l.includes('reason=' + reason) && l.includes('phase=' + phase));
}

function counterValue(reason, phase) {
    const line = observability.getRegistry().render().split('\n')
        .find(l => l.startsWith(`xchain_pbft_drops_total{reason="${reason}",phase="${phase}"}`));
    return line ? Number(line.trim().split(' ').pop()) : 0;
}

function captureLogs() {
    observability._resetObservability();
    diagnostics.resetDiagnostics();
    t.sink = { lines: [] };
    const push = (m) => t.sink.lines.push(m);
    observability.installObservability(null, {
        service: 'xchain-hub', env: {}, console: { log: push, warn: push, error: push }
    });
}

function signingPeerManager() {
    const pm = new PeerManager({
        P2P_VALIDATOR_ADDR: 'ws://self:10001',
        P2P_PORT: 0,
        P2P_HOST: '127.0.0.1',
        SEED_NODES: [],
        REQUIRE_SIGNATURES: true,
        P2P_MSG_DEDUP_TTL: 60000,
        P2P_MAX_PAYLOAD: 1048576,
        P2P_HEARTBEAT_INTERVAL: 15000,
        P2P_RECONNECT_BASE: 2000,
        P2P_RECONNECT_MAX: 60000
    }, { ...DB_METHODS, doQuery: sinon.stub().resolves([]) });
    pm.setValidatorPubkeys(new Map([[PEER, t.peerKey.getPubkeyHex()]]));
    return pm;
}

async function setUp() {
    captureLogs();
    t.msgSeq = 0;
    t.peerKey = new ValidatorIdentity(ValidatorIdentity.generate().privkeyHex);
    const pm = signingPeerManager();
    t.consensus = new Consensus(createMockHub({ peerManager: pm }));
    t.consensus.view = 3;
    await t.consensus.start();

    t.ws = new EventEmitter();
    t.ws._peerAddr = PEER;
    t.ws._remoteIp = '203.0.113.7';
    t.ws.on('message', (raw) => pm.handleInbound(t.ws, raw, PEER));

    t.exitStub = sinon.stub(process, 'exit');
    t.crashHandler = captureCrashHandler();
}

async function tearDown() {
    sinon.restore();
    if (t.consensus) await t.consensus.stop();
    t.consensus = null;
    observability._resetObservability();
    diagnostics.resetDiagnostics();
}

function registerVoteCases() {
    it('control: a well-formed signed PREPARE reaches the handler through this path', function () {
        const spy = sinon.spy(t.consensus, 'handlePrepare');
        deliver(signed('PBFT_PREPARE', { seq: 7, configDigest: 'ab'.repeat(32) }));
        expect(spy.calledOnce).to.equal(true);
        expect(t.consensus.earlyVotes.get(7)).to.have.lengthOf(1);
        expect(t.exitStub.called).to.equal(false);
    });

    it('rejects a signed PREPARE with data null without exiting, and records it as malformed', function () {
        const spy = sinon.spy(t.consensus, 'handlePrepare');
        deliver(signed('PBFT_PREPARE', null));
        expect(spy.calledOnce, 'the frame passed auth and reached the handler').to.equal(true);
        expect(t.exitStub.called, 'process exit reached').to.equal(false);
        expect(drops('malformed', 'prepare')).to.have.lengthOf(1);
        expect(counterValue('malformed', 'prepare')).to.equal(1);
        expect(t.consensus.earlyVotes.size).to.equal(0);
    });

    it('rejects a signed COMMIT with data null without exiting, and records it as malformed', function () {
        const spy = sinon.spy(t.consensus, 'handleCommit');
        deliver(signed('PBFT_COMMIT', null));
        expect(spy.calledOnce, 'the frame passed auth and reached the handler').to.equal(true);
        expect(t.exitStub.called, 'process exit reached').to.equal(false);
        expect(counterValue('malformed', 'commit')).to.equal(1);
        expect(t.consensus.earlyVotes.size).to.equal(0);
    });
}

function registerViewCases() {
    it('rejects a signed VIEW_CHANGE with data absent without exiting, and records it as malformed', function () {
        const spy = sinon.spy(t.consensus, 'handleViewChange');
        deliver(signed('PBFT_VIEW_CHANGE', undefined, { omitData: true }));
        expect(spy.calledOnce, 'the frame passed auth and reached the handler').to.equal(true);
        expect(t.exitStub.called, 'process exit reached').to.equal(false);
        expect(drops('malformed', 'view_change')).to.have.lengthOf(1);
        expect(counterValue('malformed', 'view_change')).to.equal(1);
        expect(t.consensus.pendingViewChanges.size).to.equal(0);
        expect(t.consensus.view).to.equal(3);
    });

    it('rejects a signed NEW_VIEW with data absent without exiting, and records it as malformed', function () {
        const spy = sinon.spy(t.consensus, 'handleNewView');
        deliver(signed('PBFT_NEW_VIEW', undefined, { omitData: true }));
        expect(spy.calledOnce, 'the frame passed auth and reached the handler').to.equal(true);
        expect(t.exitStub.called, 'process exit reached').to.equal(false);
        expect(counterValue('malformed', 'new_view')).to.equal(1);
        expect(t.consensus.view).to.equal(3);
    });

    it('still counts a well-formed VIEW_CHANGE after a malformed one from the same sender', function () {
        deliver(signed('PBFT_VIEW_CHANGE', null));
        deliver(signed('PBFT_VIEW_CHANGE', { view: 4, seq: 1 }));
        expect(t.exitStub.called).to.equal(false);
        expect(t.consensus.pendingViewChanges.get(4).has(PEER)).to.equal(true);
    });
}

function registerDispatchContainment() {
    it('contains a throw from any sync handler at the dispatch, so it cannot exit the hub', function () {
        sinon.stub(t.consensus, 'handleCommit').throws(new Error('unguarded field'));
        deliver(signed('PBFT_COMMIT', { seq: 9, configDigest: 'cd'.repeat(32) }));
        expect(t.exitStub.called, 'process exit reached').to.equal(false);
        expect(t.sink.lines.some(l => l.includes('COMMIT handler error') && l.includes('unguarded field')))
            .to.equal(true);
    });
}

describe('Consensus: null or absent data on a signed sync PBFT message', function () {
    beforeEach(setUp);
    afterEach(tearDown);
    registerVoteCases();
    registerViewCases();
    registerDispatchContainment();
});
