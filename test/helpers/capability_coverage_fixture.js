/*********************************************************************
 *
 * Copyright © 2025-2026 Dankest, LLC
 * Based on XChain Platform by Dankest, LLC - https://dankest.llc
 *
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * This file is part of XChain Platform. Licensed under the GNU Affero
 * General Public License v3.0 or later; see LICENSE.md. A commercial
 * license (without AGPL source-disclosure terms) is available -
 * contact legal@dankest.llc.
 *
 ********************************************************************/



// Shared fixture for the capability coverage watermark suites: a PriceAggregator over a
// mock hub whose Bitcoin view answers at a movable tip, a broadcaster over it, and the
// frames an indexer reads (the ready frame, a heartbeat and the published heights entry).

const sinon = require('sinon');
const { createMockHub, DB_METHODS } = require('./mockHub');
const proxyquire = require('proxyquire');
const PriceAggregator = require('../../src/oracle/price_aggregator');
const HubDbBroadcaster = proxyquire('../../src/peers/hub_db_broadcaster.js', { ws: { OPEN: 1 } });
const HubDbPeerCatchup = require('../../src/peers/hub_db/peer_catchup.js');
const { HUB_SCHEMA_VERSION } = require('../../src/hub_schema_version.js');
const { AdmissionHeightWatermark } = HubDbBroadcaster;

const T0 = 1_700_000_000_000;
// The BTC tip every fixture hub resolves; a test moves it to model a new block, and
// clears `pushed` to model a hub whose fresh pushed tip reads null.
const state = { tip: 1000, pushed: true };

// Catch-up doubles: each carries exactly the fields the seed and advertisement read.
const PEERS = {
    seeded:   () => ({ lastUsablePeerCount: 1, unserved: new Map(), tableCaughtUp: t => t === 'capability_snapshots' }),
    pending:  () => ({ lastUsablePeerCount: 1, unserved: new Map(), tableCaughtUp: () => false }),
    grace:    () => ({ lastUsablePeerCount: 0, bootGraceUntil: Date.now() + 60_000, tableCaughtUp: () => false }),
    ungated:  () => ({ lastUsablePeerCount: 0, bootGraceUntil: 0, tableCaughtUp: () => true }),
    unserved: () => ({ lastUsablePeerCount: 1, tableCaughtUp: () => false,
        unserved: new Map([['capability_snapshots', [{ peer: 'http://p1', reason: 'refused' }]]]) }),
    none:     () => null,
};

// A real catch-up over capability_snapshots against one connected signer peer whose
// feed serves an empty table, so its walk completes and marks the table caught up.
function realCatchup() {
    const pubkey = 'aa'.repeat(32);
    const peerManager = { validatorPubkeys: new Map(), effectiveSignerSet: new Set([pubkey]),
        peers: new Map([['ws://p1', { state: 'open', signing_pubkey: pubkey, feedUrl: 'http://p1' }]]) };
    return new HubDbPeerCatchup({ db: {}, hub: {}, peerManager, network: 'testnet',
        tables: ['capability_snapshots'], getVerifier: () => ({}),
        fetchPage: async () => ({ table: 'capability_snapshots', schema_version: HUB_SCHEMA_VERSION, rows: [] }) });
}

function makeDb(opts) {
    return { ...DB_METHODS,
        doQuery: async () => ({ affectedRows: 0 }),
        getChainTip: async () => ({ chainId: 'ff'.repeat(32), blockHeight: 1 }),
        getCapabilityCoverageMark: async () => opts.stored,
        saveCapabilityCoverageMark: async (network, height) => { opts.saves.push(height); } };
}

// A hub and its aggregator. `fail` is the set of BTC heights whose read fails for every
// capability; `onRead` runs before each read, so a test can sample mid-pass.
function makeAggregator(o) {
    const opts = Object.assign({ fail: new Set(), truncate: new Set(), signing: false, stored: null,
        peers: 'seeded', saves: [], onRead: null }, o || {});
    const db = makeDb(opts);
    const validators = [{ pubkey: 'ab'.repeat(32), source: 'tb1qcover', weight: '250000.00000000' }];
    const hub = createMockHub({ db });
    Object.assign(hub, { db, network: 'testnet', hubDbBroadcaster: { subscribers: new Set(), broadcastRow() {}, broadcastDeletion() {} },
        capabilitySnapshot: {
            getWeightSnapshot: async (capability, block) => {
                if (opts.onRead) await opts.onRead(capability, block);
                if (opts.fail.has(block)) return null;
                return { capability, blockIndex: block, count: 1, truncated: opts.truncate.has(block), validators };
            },
            getSnapshot: async () => null } });
    if (opts.signing) {
        Object.assign(hub, { identity: { id: 'k' }, oracleConsensus: {}, stateCheckpoints: {},
            crossChainCalls: {}, attestationBatchPublisher: {} });
    }
    const peerCatchup = PEERS[opts.peers]();
    if (peerCatchup) hub.peerCatchup = peerCatchup;
    hub.getPeerManager = () => (peerCatchup ? {} : null);
    hub.resolveBtcLatestBlock = async () => state.tip;
    hub.resolveFreshPushedBtcTip = async () => (state.pushed ? { blockHeight: state.tip } : null);
    const agg = new PriceAggregator(hub);
    hub.priceAggregator = agg;
    return { agg, hub, opts };
}

function makeBroadcaster(hub, relay) {
    const b = new HubDbBroadcaster({}, { doQuery: async () => [] });
    b.admissionWatermark = new AdmissionHeightWatermark({ ATTESTATION_ROUND_TIMEOUT_MS: 100000,
        ORACLE_ROUND_INTERVAL: 200000, HUB_ADMISSION_RELAY: relay ? '1' : '' });
    b._admissionHub = hub;
    return b;
}

// What the hub publishes for capability_snapshots.BTC after a sample, with every tip
// observation long settled so no round window can be what withholds it. Null is no entry.
function published(b) {
    const w = b.admissionWatermark;
    w.observeTip('BTC', state.tip, T0);
    b.sampleCapabilityCoverage(b._admissionHub, w);
    const entry = w.heights(T0 + 10_000_000).capability_snapshots;
    return entry ? entry.BTC : null;
}

async function passes(agg, n) {
    for (let i = 0; i < n; i++) await agg.runPriceCapabilityDerivation();
}

// The frame a heartbeat carries: one broadcastWatermark to one connected socket.
function heartbeat(b) {
    const ws = { readyState: 1, bufferedAmount: 0, _hubBuffered: 0, send: sinon.stub(), close: sinon.stub(), on: sinon.stub() };
    b.subscribers.add(ws);
    b.broadcastWatermark();
    b.subscribers.delete(ws);
    return JSON.parse(ws.send.firstCall.args[0]);
}

async function readyFrame(b) {
    const ws = { readyState: 1, bufferedAmount: 0, _hubBuffered: 0,
        send: sinon.stub(), close: sinon.stub(), on: sinon.stub() };
    await b.addSubscriber(ws);
    return JSON.parse(ws.send.firstCall.args[0]);
}

// The per-test hooks every coverage suite installs: a short lookback window, the tip
// back at 1000, and every broadcaster a test made stopped. Returns the tracker a test
// passes each broadcaster through.
function useCoverageFixture() {
    let saved, made;
    beforeEach(function () {
        saved = process.env.HUB_PRICE_CAPABILITY_DERIVE_LOOKBACK_BLOCKS;
        process.env.HUB_PRICE_CAPABILITY_DERIVE_LOOKBACK_BLOCKS = '8';
        state.tip = 1000;
        state.pushed = true;
        made = [];
    });
    afterEach(function () {
        if (saved === undefined) delete process.env.HUB_PRICE_CAPABILITY_DERIVE_LOOKBACK_BLOCKS;
        else process.env.HUB_PRICE_CAPABILITY_DERIVE_LOOKBACK_BLOCKS = saved;
        for (const b of made) b.stop();
        sinon.restore();
    });
    return b => { made.push(b); return b; };
}

module.exports = { state, PEERS, realCatchup, makeAggregator, makeBroadcaster, published, passes,
    heartbeat, readyFrame, useCoverageFixture };
