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

const sinon        = require('sinon');
const { expect }   = require('chai');
const fc           = require('fast-check');
const EventEmitter = require('events');
const gen          = require('./helpers/generators');
const logger       = require('../../src/observability').getLogger();

// PeerManager is constructed directly, so we need to mock its dependencies
// but call handleInbound, buildEnvelope, makeId directly.
const PeerManager = require('../../src/peers/manager');

const SELF_ADDR = 'ws://self-validator:10001';
const SEEN_IDS_FUZZ_DEFAULT_SEED = 85750309;
const SEEN_IDS_FUZZ_RUNS = 100;



let pm, dbStub;

function mockWs() {
    return {
        _peerAddr:  null,
        readyState: 1, // WebSocket.OPEN
        close:      sinon.stub(),
        send:       sinon.stub()
    };
}
function registerBeforeEachHook() {

    beforeEach(function () {
        dbStub = { doQuery: sinon.stub().resolves([]), setP2pPeer: sinon.stub().resolves() };
        pm = new PeerManager({
            P2P_VALIDATOR_ADDR:  SELF_ADDR,
            REQUIRE_SIGNATURES:  false,
            P2P_MSG_DEDUP_TTL:   60000,
            P2P_MAX_PAYLOAD:     1048576,
            P2P_PORT:            19999,
            P2P_HOST:            '127.0.0.1'
        }, dbStub);
        // Initialize the internal structures that handleInbound uses
        pm.validatorAddr = SELF_ADDR;
        pm.seenIds = new Map();
        pm.peers = new Map();
    });
}

function registerAfterEachHook() {

    afterEach(function () {
        pm.removeAllListeners();
        sinon.restore();
    });
}

function registerHandleInboundRobustnessTestCases1() {

        it('arbitrary JSON objects never crash handleInbound', function () {
            // handleInbound does JSON.parse then accesses envelope.type etc.
            // JSON.parse("null") → null, and null.type throws. This tests that
            // object-shaped JSON never crashes (non-object JSON is handled by
            // the non-JSON test below via the catch in JSON.parse).
            fc.assert(fc.property(
                fc.oneof(
                    fc.record({}),
                    fc.dictionary(
                        fc.string({ minLength: 1, maxLength: 10 }),
                        fc.oneof(fc.string({ maxLength: 20 }), fc.integer(), fc.boolean(), fc.constant(null))
                    ),
                    fc.record({
                        type:      fc.oneof(fc.string({ maxLength: 20 }), fc.integer(), fc.constant(null)),
                        id:        fc.oneof(fc.string({ maxLength: 20 }), fc.integer(), fc.constant(null)),
                        sender:    fc.oneof(fc.string({ maxLength: 30 }), fc.integer(), fc.constant(null)),
                        timestamp: fc.oneof(fc.integer(), fc.string({ maxLength: 10 }), fc.constant(null)),
                        data:      fc.anything({ maxDepth: 2 })
                    })
                ),
                function (payload) {
                    let ws = mockWs();
                    expect(function () { pm.handleInbound(ws, JSON.stringify(payload), null); }).to.not.throw();
                }
            ), { numRuns: 300 });
        });

        it('non-JSON strings never crash handleInbound', function () {
            sinon.stub(logger, 'warn');
            fc.assert(fc.property(
                fc.string({ minLength: 0, maxLength: 500 }),
                function (raw) {
                    let ws = mockWs();
                    expect(function () { pm.handleInbound(ws, raw, null); }).to.not.throw();
                }
            ), { numRuns: 300 });
        });
}

function registerHandleInboundRobustnessTestCases2() {

        it('malformed envelopes are always silently dropped (no message emitted)', function () {
            // Note: handleInbound does JSON.parse then accesses envelope.type.
            // If JSON.parse produces null, number, string, or array, envelope.type
            // throws TypeError. This is a real bug: the try/catch only covers
            // JSON.parse, not the field access. We filter to only test object-shaped
            // malformed envelopes; the non-object case is documented below.
            let objectMalformed = fc.oneof(
                fc.constant({}),
                fc.constant({ type: 123, id: 'abc', sender: 'x', timestamp: 1 }),
                fc.constant({ type: 'T', id: 123, sender: 'x', timestamp: 1 }),
                fc.constant({ type: 'T', id: 'abc', timestamp: 1 }),
                fc.constant({ type: 'T', id: 'abc', sender: 'x', timestamp: 'bad' }),
                fc.constant({ type: '', id: 'abc', sender: 'x', timestamp: 1 }),
                fc.constant({ type: 'T', id: '', sender: 'x', timestamp: 1 }),
                fc.constant({ type: 'T', id: 'abc', sender: '', timestamp: 1 }),
                fc.constant([1, 2, 3])  // Array: envelope.type returns undefined → early return
            );

            fc.assert(fc.property(objectMalformed, function (badEnvelope) {
                let ws = mockWs();
                let raw = JSON.stringify(badEnvelope);
                let emitted = 0;
                pm.on('message', function () { emitted++; });
                pm.handleInbound(ws, raw, null);
                expect(emitted).to.equal(0);
                pm.removeAllListeners('message');
            }), { numRuns: 100 });
        });

        it('non-object JSON values (null, number, string, boolean) are silently dropped', function () {
            let nonObjectJson = fc.oneof(
                fc.constant('null'),
                fc.constant('42'),
                fc.constant('"hello"'),
                fc.constant('true'),
                fc.constant('false')
            );
            fc.assert(fc.property(nonObjectJson, function (raw) {
                let ws = mockWs();
                let emitted = 0;
                pm.on('message', function () { emitted++; });
                expect(function () { pm.handleInbound(ws, raw, null); }).to.not.throw();
                expect(emitted).to.equal(0);
                pm.removeAllListeners('message');
            }), { numRuns: 10 });
        });
}

function registerHandleInboundRobustnessTestCases3() {

        it('valid envelope from non-self sender is emitted exactly once', function () {
            fc.assert(fc.property(gen.fc_p2pEnvelope(SELF_ADDR), function (envelope) {
                // Reset dedup for each property run
                pm.seenIds.clear();
                let ws = mockWs();
                ws._peerAddr = envelope.sender;
                // Register the peer so lastSeen update doesn't fail
                pm.peers.set(envelope.sender, { ws: ws, state: 'open', lastSeen: 0 });

                let emitted = 0;
                pm.on('message', function () { emitted++; });
                pm.handleInbound(ws, JSON.stringify(envelope), envelope.sender);
                expect(emitted).to.equal(1);
                pm.removeAllListeners('message');
            }), { numRuns: 200 });
        });

        it('duplicate message IDs are always deduplicated', function () {
            fc.assert(fc.property(gen.fc_p2pEnvelope(SELF_ADDR), function (envelope) {
                pm.seenIds.clear();
                let ws = mockWs();
                ws._peerAddr = envelope.sender;
                pm.peers.set(envelope.sender, { ws: ws, state: 'open', lastSeen: 0 });

                let raw = JSON.stringify(envelope);
                let emitted = 0;
                pm.on('message', function () { emitted++; });

                pm.handleInbound(ws, raw, envelope.sender);
                pm.handleInbound(ws, raw, envelope.sender);
                pm.handleInbound(ws, raw, envelope.sender);

                expect(emitted).to.equal(1);
                pm.removeAllListeners('message');
            }), { numRuns: 200 });
        });
}

function seenIdsFuzzSeed() {
    // Override PEER_MANAGER_SEEN_IDS_FUZZ_SEED with a signed 32-bit integer to replay a CI run.
    const configured = process.env.PEER_MANAGER_SEEN_IDS_FUZZ_SEED;
    if (configured === undefined) return SEEN_IDS_FUZZ_DEFAULT_SEED;

    const seed = Number(configured);
    if (!Number.isInteger(seed) || seed < -2147483648 || seed > 2147483647) {
        throw new Error('PEER_MANAGER_SEEN_IDS_FUZZ_SEED must be a signed 32-bit integer');
    }
    return seed;
}

function assertSeenIdsMapGrowth() {
    const seed = seenIdsFuzzSeed();
    let iteration = 0;
    const clock = sinon.useFakeTimers({ now: 1700000000000 });
    sinon.stub(pm, 'recordPeer');
    console.log('seenIds fuzz seed: ' + seed);

    try {
        fc.assert(fc.property(
            fc.array(gen.fc_p2pEnvelope(SELF_ADDR), { minLength: 1, maxLength: 10 }),
            function (envelopes) {
                iteration++;
                pm.seenIds.clear();
                pm.peers.clear();
                pm.peerMsgCounts.clear();
                const uniqueIds = new Set(envelopes.map(envelope => envelope.id));

                for (const envelope of envelopes) {
                    const ws = mockWs();
                    ws._peerAddr = envelope.sender;
                    pm.peers.set(envelope.sender, {
                        ws,
                        state: 'open',
                        lastSeen: 0,
                        inbound: true,
                        validatorAddr: envelope.sender
                    });
                    pm.handleInbound(ws, JSON.stringify(envelope), envelope.sender);
                }

                expect(pm.seenIds.size).to.equal(uniqueIds.size);
            }
        ), { seed, numRuns: SEEN_IDS_FUZZ_RUNS, endOnFailure: true });
    } catch (error) {
        console.error('seenIds fuzz failure: seed=' + seed + ' iteration=' + iteration);
        throw error;
    } finally {
        clock.restore();
    }
}

function registerHandleInboundRobustnessTestCases4() {

        it('envelope from self address is never emitted', function () {
            fc.assert(fc.property(
                fc.string({ unit: fc.constantFrom('A','B','C','_'), minLength: 3, maxLength: 15 }),
                fc.string({ unit: fc.constantFrom('a','b','1','2','-'), minLength: 5, maxLength: 20 }),
                function (type, id) {
                    pm.seenIds.clear();
                    let ws = mockWs();
                    ws._peerAddr = null;
                    let selfEnvelope = {
                        type:      type,
                        id:        id,
                        sender:    SELF_ADDR,
                        timestamp: Date.now(),
                        data:      {}
                    };

                    let emitted = 0;
                    pm.on('message', function () { emitted++; });
                    pm.handleInbound(ws, JSON.stringify(selfEnvelope), null);
                    expect(emitted).to.equal(0);
                    pm.removeAllListeners('message');
                }
            ), { numRuns: 100 });
        });

        it('seenIds map grows by exactly the count of unique message IDs', assertSeenIdsMapGrowth);

}

function registerHandleInboundRobustnessTests() {

    // -----------------------------------------------------------------
    // handleInbound(): structural robustness
    // -----------------------------------------------------------------

    describe('handleInbound() robustness', function () {
        registerHandleInboundRobustnessTestCases1();
        registerHandleInboundRobustnessTestCases2();
        registerHandleInboundRobustnessTestCases3();
        registerHandleInboundRobustnessTestCases4();
    });
}

function registerBuildEnvelopeTests() {

    // -----------------------------------------------------------------
    // buildEnvelope()
    // -----------------------------------------------------------------

    describe('buildEnvelope()', function () {

        it('all required fields are always present and correctly typed', function () {
            fc.assert(fc.property(
                fc.string({ minLength: 1, maxLength: 20 }),
                fc.record({ key: fc.string({ maxLength: 10 }) }),
                function (type, data) {
                    let env = pm.buildEnvelope(type, data);
                    expect(env).to.have.property('type', type);
                    expect(env).to.have.property('id').that.is.a('string').and.not.empty;
                    expect(env).to.have.property('sender', SELF_ADDR);
                    expect(env).to.have.property('timestamp').that.is.a('number');
                    expect(env).to.have.property('data');
                }
            ), { numRuns: 200 });
        });
    });
}

function registerMakeIdTests() {

    // -----------------------------------------------------------------
    // makeId()
    // -----------------------------------------------------------------

    describe('makeId()', function () {

        it('generated IDs are globally unique across rapid successive calls', function () {
            fc.assert(fc.property(fc.integer({ min: 2, max: 100 }), function (count) {
                let ids = Array.from({ length: count }, function () { return pm.makeId(); });
                expect(new Set(ids).size).to.equal(ids.length);
            }), { numRuns: 50 });
        });
    });
}
describe('Fuzz: PeerManager', function () {
    this.timeout(30000);
    registerBeforeEachHook();
    registerAfterEachHook();
    registerHandleInboundRobustnessTests();
    registerBuildEnvelopeTests();
    registerMakeIdTests();
});
