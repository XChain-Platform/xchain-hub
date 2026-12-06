/*********************************************************************
 *
 * Copyright © 2025–2026 Dankest, LLC
 * Based on XChain Platform by Dankest, LLC – https://dankest.llc
 *
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * This file is part of XChain Platform. Licensed under the GNU Affero
 * General Public License v3.0 or later; see LICENSE.md. A commercial
 * license (without AGPL source-disclosure terms) is available -
 * contact legal@dankest.llc.
 *
 **********************************************************************
 *
 * XChain Hub - AttestationPublisher unit tests
 *
 * Covers: constructor defaults, start/stop lifecycle, buildAttestationResponseWire,
 * enqueue/readQueue/rewriteQueue/removeFromQueue, getBroadcaster, myRank,
 * computeResponsible, fetchPendingRequestIds, resolveBtcIndexerUrl,
 * defaultBroadcast, onRequestFinalized edge cases (no-sigs, oversized payload).
 *
 ********************************************************************/

'use strict';

const fs    = require('fs');
const os    = require('os');
const path  = require('path');
const sinon = require('sinon');
const nock  = require('nock').default;
const { expect } = require('chai');
const AttestationPublisher = require('../../../../../src/attestation/publisher');
const { waitUntil } = require('../../../../helpers/waitUntil');
const { DB_METHODS } = require('../../../../helpers/mockHub.js');

const MY_PUB     = 'aa'.repeat(32);
const LEADER_PUB = 'bb'.repeat(32);
const OTHER_PUB  = 'cc'.repeat(32);

// ---------- hub factory (mirrors AttestationPublisherReplay pattern) --------

function makeHub(myPub, overrides) {
    overrides = overrides || {};
    return Object.assign({
        getIdentity: () => ({ getPubkeyHex: () => myPub }),
        p2pConfig: {},
        attestationConsensus: null,
        capabilitySnapshot: {
            getSnapshot: async () => ({ validators: [{ pubkey: myPub }, { pubkey: LEADER_PUB }] })
        },
        resolveBtcIndexerUrl: async () => 'http://indexer.local/rpc',
        btcIndexerHeaders: () => ({})
    }, overrides);
}

// Create a publisher with a unique tmpdir queue path per test.
function makePublisher(myPub, hubOverrides) {
    const pub = new AttestationPublisher(makeHub(myPub || MY_PUB, hubOverrides));
    pub.queuePath = path.join(os.tmpdir(), 'attest-pub-' + process.pid + '-' + Math.floor(Math.random() * 1e9) + '.jsonl');
    return pub;
}

function writeQueue(file, entries) {
    fs.writeFileSync(file, entries.map(e => JSON.stringify(e)).join('\n') + (entries.length ? '\n' : ''));
}

function readQueue(file) {
    if (!fs.existsSync(file)) return [];
    return fs.readFileSync(file, 'utf8').split('\n').filter(l => l.trim()).map(l => JSON.parse(l));
}

// ---------- constructor --------------------------------------------------

// ---------- setBroadcastHook / setWalletSignHook / setEncoder ---------------

// ---------- start / stop ----------------------------------------------------

// ---------- buildAttestationResponseWire ------------------------------------

// ---------- enqueue / readQueue / rewriteQueue / removeFromQueue --------

// ---------- getBroadcaster -------------------------------------------------

// ---------- myRank ---------------------------------------------------------

// ---------- computeResponsible ---------------------------------------------

// ---------- resolveBtcIndexerUrl -------------------------------------------

// ---------- fetchPendingRequestIds -----------------------------------------

// ---------- onRequestFinalized edge cases -----------------------------------

// ---------- processQueue extra paths not covered by replay suite -----------

// ---------- defaultBroadcast -----------------------------------------------

// ---------- items 2674 / 2676 / 2678 / 2681: effector-safety guards ----------

// ── attest_published_requests retention (#4869) ────────────────────────────────
// The durable marker table gained one row per paid ATTEST request and never lost
// one, so a money-bearing broadcast path grew a table without bound while its
// oracle_published_rounds sibling was swept. Retention may only ever touch
// CONFIRMED rows (a sent_at NULL row is the quarantine marker an operator
// reconciles by hand), may never touch a request still on the durable WAL, and may
// never reach inside the horizon in which a live path can still surface the
// request, which is the longest provider deadline_window_blocks.

{
const wireFor = (rid) => 'ATTEST|1|' + rid + '|http_get|Zm9v|ok||1|' + MY_PUB + '|' + 'ee'.repeat(64);

const hookAt68170 = function () {
        sinon.restore();
        delete process.env.ATTEST_ENABLED;
        delete process.env.ATTEST_MAX_PUBLISHES_PER_WINDOW;
        delete process.env.ATTEST_SPEND_WINDOW_MS;
    };

// ── The at-most-once guard must survive a restart ──

    // Minimal hub DB double over the attest_published_requests marker table. Models the
    // per-outcome columns the real statements maintain: `sent_statuses` accumulates one
    // entry per completed publication and `intent_status` names the armed one.
    function makeMarkerDb(rows, failOn) {
        const calls = [];
        return { ...DB_METHODS,
            calls,
            doQuery: async (sql, params) => {
                calls.push({ sql, params });
                if (failOn && failOn.test(sql)) throw new Error('marker table unreachable');
                if (/^SELECT/.test(sql)) {
                    return /WHERE request_id/.test(sql)
                        ? rows.filter(r => r.request_id === params[0])
                        : rows.slice();
                }
                if (/^INSERT/.test(sql)) {
                    // ON DUPLICATE KEY UPDATE intent_status: arms the intent either way.
                    const row = rows.find(r => r.request_id === params[0]);
                    if (row) row.intent_status = params[1];
                    else rows.push({ request_id: params[0], txid: null, sent_at: null,
                                     sent_statuses: null, intent_status: params[1] });
                    return {};
                }
                if (/SET intent_status = NULL/.test(sql)) {
                    // The disarm, scoped to the status this caller armed.
                    const row = rows.find(r => r.request_id === params[0] && r.intent_status === params[1]);
                    if (row) row.intent_status = null;
                    return {};
                }
                if (/^UPDATE/.test(sql)) {
                    // The confirmation: params are [txid, status, status, request_id].
                    const row = rows.find(r => r.request_id === params[3]);
                    if (row) {
                        row.txid = params[0];
                        row.sent_at = new Date();
                        row.intent_status = null;
                        const listed = String(row.sent_statuses || '').split(',').filter(s => s);
                        if (!listed.includes(params[1])) listed.push(params[1]);
                        row.sent_statuses = listed.join(',');
                    }
                    return {};
                }
                if (/^DELETE/.test(sql)) {
                    // ... WHERE request_id = ? AND sent_at IS NULL: a confirmed marker survives.
                    const i = rows.findIndex(r => r.request_id === params[0]);
                    if (i >= 0 && (rows[i].sent_at === null || rows[i].sent_at === undefined)) rows.splice(i, 1);
                    return {};
                }
                return {};
            }
        };
    }

// ── item 2678 kill switch ──
describe('AttestationPublisher: effector-safety guards', function () { afterEach(hookAt68170); it('defaults to enabled', function () {
        expect(makePublisher(MY_PUB).enabled).to.equal(true);
    }); });

describe('AttestationPublisher: effector-safety guards', function () { afterEach(hookAt68170); it('disabled: onRequestFinalized enqueues and broadcasts nothing (item 2678)', async function () {
        process.env.ATTEST_ENABLED = 'false';
        const pub = makePublisher(MY_PUB);
        fs.writeFileSync(pub.queuePath, '');
        const bcast = sinon.stub().resolves({ txid: 'x' });
        pub.setBroadcastHook(bcast);
        await pub.onRequestFinalized({
            requestId: '33'.repeat(32), providerId: 'http_get', responseBody: Buffer.from('ok'),
            status: 'ok', meta: '', signatures: [{ pubkey: MY_PUB, sig: 'ee'.repeat(64) }], leaderPubkey: MY_PUB
        });
        expect(bcast.called).to.equal(false);
        expect(readQueue(pub.queuePath).length).to.equal(0);
    }); });

describe('AttestationPublisher: effector-safety guards', function () { afterEach(hookAt68170); it('disabled: processQueue does not query the indexer or broadcast (item 2678)', async function () {
        process.env.ATTEST_ENABLED = 'false';
        const pub = makePublisher(MY_PUB);
        const fetchStub = sinon.stub(pub, 'fetchPendingRequestIds').resolves(new Set());
        const bcast = sinon.stub().resolves({ txid: 'x' });
        pub.setBroadcastHook(bcast);
        writeQueue(pub.queuePath, [{ ts: Date.now() - 10 * 60000, requestId: '33'.repeat(32),
            wire: wireFor('33'.repeat(32)), responsible: [MY_PUB], leaderPubkey: MY_PUB }]);
        await pub.processQueue();
        expect(fetchStub.called).to.equal(false);
        expect(bcast.called).to.equal(false);
    }); });

// ── item 2681 enqueue-gate: no spend without a durable record ──
describe('AttestationPublisher: effector-safety guards', function () { afterEach(hookAt68170); it('leader skips broadcast when the durable enqueue fails (item 2681)', async function () {
        const pub = makePublisher(MY_PUB);
        pub.queuePath = '/nonexistent-root/cannot-write.jsonl';
        const bcast = sinon.stub().resolves({ txid: 'x' });
        pub.setBroadcastHook(bcast);
        const errStub = sinon.stub(console, 'error');
        await pub.onRequestFinalized({
            requestId: '77'.repeat(32), providerId: 'http_get', responseBody: Buffer.from('ok'),
            status: 'ok', meta: '', signatures: [{ pubkey: MY_PUB, sig: 'ee'.repeat(64) }], leaderPubkey: MY_PUB
        });
        expect(bcast.called, 'must not spend a BTC fee without a durable record').to.equal(false);
        expect(pub._enqueueFailures).to.equal(1);
        errStub.restore();
    }); });

// ── item 2681 durable spend-audit record ──
describe('AttestationPublisher: effector-safety guards', function () { afterEach(hookAt68170); it('writes an append-only spend-audit record on a successful broadcast (item 2681)', async function () {
        const pub = makePublisher(MY_PUB);
        pub.spendLogPath = path.join(os.tmpdir(), 'attest-spend-' + process.pid + '-' + Math.floor(Math.random() * 1e9) + '.jsonl');
        const rid = 'ab'.repeat(32);
        pub.setBroadcastHook(sinon.stub().resolves({ txid: 'txid-123' }));
        sinon.stub(pub, 'fetchPendingRequestIds').resolves(new Set([rid]));
        writeQueue(pub.queuePath, [{ ts: Date.now() - 10 * 60000, requestId: rid, wire: wireFor(rid),
            responsible: [MY_PUB], leaderPubkey: MY_PUB }]);
        await pub.processQueue();
        const recs = readQueue(pub.spendLogPath);
        expect(recs.length).to.equal(1);
        expect(recs[0].txid).to.equal('txid-123');
        expect(recs[0].requestId).to.equal(rid);
        try { fs.unlinkSync(pub.spendLogPath); } catch (_) {}
    }); });

// ── item 2676 per-window BTC spend ceiling ──
describe('AttestationPublisher: effector-safety guards', function () { afterEach(hookAt68170); it('sweep stops at the per-window ceiling, retaining the rest (item 2676)', async function () {
        process.env.ATTEST_MAX_PUBLISHES_PER_WINDOW = '1';
        const pub = makePublisher(MY_PUB);
        const rid1 = '88'.repeat(32), rid2 = '99'.repeat(32);
        pub.setBroadcastHook(sinon.stub().resolves({ txid: 'x' }));
        const bcast = pub.broadcastFn;
        sinon.stub(pub, 'fetchPendingRequestIds').resolves(new Set([rid1, rid2]));
        writeQueue(pub.queuePath, [
            { ts: Date.now() - 10 * 60000, requestId: rid1, wire: wireFor(rid1), responsible: [MY_PUB], leaderPubkey: MY_PUB },
            { ts: Date.now() - 10 * 60000, requestId: rid2, wire: wireFor(rid2), responsible: [MY_PUB], leaderPubkey: MY_PUB }
        ]);
        await pub.processQueue();
        expect(bcast.calledOnce).to.equal(true);
        expect(readQueue(pub.queuePath).length).to.equal(1);
    }); });

// ── item 2674 ambiguous send: never blind re-broadcast ──
describe('AttestationPublisher: effector-safety guards', function () { afterEach(hookAt68170); it('marks an ambiguous live-broadcast failure and retains the entry (item 2674)', async function () {
        const pub = makePublisher(MY_PUB);
        fs.writeFileSync(pub.queuePath, '');
        const timeout = new Error('socket timeout'); timeout.code = 'ETIMEDOUT';
        pub.setBroadcastHook(sinon.stub().rejects(timeout));
        const rid = '33'.repeat(32);
        await pub.onRequestFinalized({
            requestId: rid, providerId: 'http_get', responseBody: Buffer.from('ok'),
            status: 'ok', meta: '', signatures: [{ pubkey: MY_PUB, sig: 'ee'.repeat(64) }], leaderPubkey: MY_PUB
        });
        expect(pub._ambiguousSends.has(rid)).to.equal(true);
        expect(pub._publishedRequests.has(rid)).to.equal(false);
        expect(readQueue(pub.queuePath).length).to.equal(1);   // retained for the sweep
    }); });

describe('AttestationPublisher: effector-safety guards', function () { afterEach(hookAt68170); it('sweep DEFERS re-broadcast of a recently-ambiguous, still-pending request (item 2674)', async function () {
        const pub = makePublisher(MY_PUB);
        const rid = '44'.repeat(32);
        pub._ambiguousSends.set(rid, Date.now());   // just now, within cooldown
        const bcast = sinon.stub().resolves({ txid: 'x' });
        pub.setBroadcastHook(bcast);
        sinon.stub(pub, 'fetchPendingRequestIds').resolves(new Set([rid]));
        writeQueue(pub.queuePath, [{ ts: Date.now() - 10 * 60000, requestId: rid, wire: wireFor(rid),
            responsible: [MY_PUB], leaderPubkey: MY_PUB }]);
        await pub.processQueue();
        expect(bcast.called, 'must not re-broadcast within the ambiguous cooldown').to.equal(false);
        expect(readQueue(pub.queuePath).length).to.equal(1);
    }); });

describe('AttestationPublisher: effector-safety guards', function () { afterEach(hookAt68170); it('sweep re-broadcasts once the ambiguous cooldown passes and it is still pending (item 2674)', async function () {
        const pub = makePublisher(MY_PUB);
        const rid = '55'.repeat(32);
        pub.ambiguousCooldownMs = 1000;
        pub._ambiguousSends.set(rid, Date.now() - 5000);   // older than cooldown
        const bcast = sinon.stub().resolves({ txid: 'x' });
        pub.setBroadcastHook(bcast);
        sinon.stub(pub, 'fetchPendingRequestIds').resolves(new Set([rid]));
        writeQueue(pub.queuePath, [{ ts: Date.now() - 10 * 60000, requestId: rid, wire: wireFor(rid),
            responsible: [MY_PUB], leaderPubkey: MY_PUB }]);
        await pub.processQueue();
        expect(bcast.calledOnce).to.equal(true);
        expect(pub._ambiguousSends.has(rid)).to.equal(false);
    }); });

describe('AttestationPublisher: effector-safety guards', function () { afterEach(hookAt68170); it('sweep drops an ambiguous request that has LEFT the pending set, without re-broadcast (item 2674)', async function () {
        const pub = makePublisher(MY_PUB);
        const rid = '66'.repeat(32);
        pub._ambiguousSends.set(rid, Date.now());
        const bcast = sinon.stub().resolves({ txid: 'x' });
        pub.setBroadcastHook(bcast);
        sinon.stub(pub, 'fetchPendingRequestIds').resolves(new Set());   // landed/expired
        writeQueue(pub.queuePath, [{ ts: Date.now() - 10 * 60000, requestId: rid, wire: wireFor(rid),
            responsible: [MY_PUB], leaderPubkey: MY_PUB }]);
        await pub.processQueue();
        expect(bcast.called).to.equal(false);
        expect(pub._ambiguousSends.has(rid)).to.equal(false);
        expect(readQueue(pub.queuePath).length).to.equal(0);
    }); });

// ── The spend ceiling must hold across the awaited broadcast ──
describe('AttestationPublisher: effector-safety guards', function () { afterEach(hookAt68170); it('two concurrent finalized events cannot both pass a ceiling of 1', async function () {
        process.env.ATTEST_MAX_PUBLISHES_PER_WINDOW = '1';
        const pub = makePublisher(MY_PUB);
        fs.writeFileSync(pub.queuePath, '');

        // Park every broadcast until both handlers have reached the await: that is the
        // interleaving the pure-predicate allow() could not survive, since both
        // handlers then read the same pre-send count and both spend a real fee.
        let release;
        const gate = new Promise(res => { release = res; });
        const bcast = sinon.stub().callsFake(async () => { await gate; return { txid: 'x' }; });
        pub.setBroadcastHook(bcast);

        const finalize = (rid) => pub.onRequestFinalized({
            requestId: rid, providerId: 'http_get', responseBody: Buffer.from('ok'),
            status: 'ok', meta: '', signatures: [{ pubkey: MY_PUB, sig: 'ee'.repeat(64) }], leaderPubkey: MY_PUB
        });
        const inFlight = [finalize('a1'.repeat(32)), finalize('b2'.repeat(32))];
        release();
        await Promise.all(inFlight);

        expect(bcast.callCount, 'a ceiling of 1 must admit exactly one irreversible send').to.equal(1);
        expect(pub.spendGuard.stats().count.inWindow).to.equal(1);
    }); });

describe('AttestationPublisher: effector-safety guards', function () { afterEach(hookAt68170); it('startup hydration adopts sent markers and quarantines intent-only rows', async function () {
        const sent = 'd4'.repeat(32), intent = 'e5'.repeat(32);
        const db = makeMarkerDb([
            { request_id: sent,   txid: 'tx-1', sent_at: new Date() },
            { request_id: intent, txid: null,   sent_at: null }
        ]);
        const pub = makePublisher(MY_PUB, { db });
        await pub.hydratePublishedMarkers();
        expect(pub._publishedRequests.has(sent)).to.equal(true);
        expect(pub._quarantinedRequests.has(intent)).to.equal(true);
        expect(pub._quarantinedRequests.has(sent)).to.equal(false);
        expect(pub.getPublisherStats().quarantined).to.equal(1);
    }); });

describe('AttestationPublisher: effector-safety guards', function () { afterEach(hookAt68170); it('sweep does NOT re-broadcast a still-pending request with a durable sent marker', async function () {
        // The restart case: fresh process (empty in-process guards), the response was
        // broadcast before the crash and is still PENDING because it is not yet mined.
        const rid = 'd6'.repeat(32);
        const db = makeMarkerDb([{ request_id: rid, txid: 'tx-pre-crash', sent_at: new Date() }]);
        const pub = makePublisher(MY_PUB, { db });
        const bcast = sinon.stub().resolves({ txid: 'x' });
        pub.setBroadcastHook(bcast);
        sinon.stub(pub, 'fetchPendingRequestIds').resolves(new Set([rid]));
        writeQueue(pub.queuePath, [{ ts: Date.now() - 10 * 60000, requestId: rid, wire: wireFor(rid),
            responsible: [MY_PUB], leaderPubkey: MY_PUB }]);
        await pub.processQueue();
        expect(bcast.called, 'a second BTC fee for an already-sent response').to.equal(false);
        expect(readQueue(pub.queuePath).length).to.equal(0);
    }); });

describe('AttestationPublisher: chain-era reorg replay', function () { afterEach(hookAt68170); it('re-publishes a pending v7 when its durable marker txid is unknown', async function () {
        const rid = 'd7'.repeat(32);
        const oldTxid = 'ab'.repeat(32);
        const rows = [{ request_id: rid, txid: oldTxid, sent_at: new Date(),
                        sent_statuses: 'ok', intent_status: null }];
        const db = makeMarkerDb(rows);
        const pub = makePublisher(MY_PUB, { db, network: 'regtest' });
        const bcast = sinon.stub().resolves({ txid: 'cd'.repeat(32) });
        const getTxStatus = sinon.stub().resolves({ status: 'unknown' });
        pub.setBroadcastHook(bcast);
        pub.setEncoder({ getTxStatus });
        sinon.stub(pub, 'fetchPendingRequestIds').resolves(new Set([rid]));
        writeQueue(pub.queuePath, [{ ts: Date.now() - 10 * 60000, requestId: rid,
            wire: 'ATTEST|7|' + rid, status: 'ok', requestBlock: 1,
            responsible: [MY_PUB], leaderPubkey: MY_PUB }]);

        await pub.processQueue();

        expect(getTxStatus.calledOnceWithExactly(oldTxid)).to.equal(true);
        expect(bcast.calledOnce).to.equal(true);
        expect(readQueue(pub.queuePath)).to.have.length(1);
        expect(rows[0].txid).to.equal('cd'.repeat(32));
    }); });

describe('AttestationPublisher: chain-era reorg replay', function () { afterEach(hookAt68170); it('retains a normal successful publication and replays it when that tx becomes unknown', async function () {
        const rid = 'd8'.repeat(32);
        const oldTxid = 'ef'.repeat(32);
        const rows = [];
        const db = makeMarkerDb(rows);
        const pub = makePublisher(MY_PUB, { db, network: 'regtest' });
        const bcast = sinon.stub();
        bcast.onFirstCall().resolves({ txid: oldTxid });
        bcast.onSecondCall().resolves({ txid: 'fa'.repeat(32) });
        pub.setBroadcastHook(bcast);
        pub.setEncoder({ getTxStatus: sinon.stub().resolves({ status: 'unknown' }) });
        pub.leaderRetryMs = 0;

        await pub.onRequestFinalized({
            requestId: rid, providerId: 'http_get', responseBody: Buffer.from('ok'),
            status: 'ok', meta: '', request: { block_index: 1, redundancy: 1 },
            signatures: [{ pubkey: MY_PUB, sig: 'ee'.repeat(64) }], leaderPubkey: MY_PUB
        });
        expect(readQueue(pub.queuePath)).to.have.length(1);

        sinon.stub(pub, 'fetchPendingRequestIds').resolves(new Set([rid]));
        await pub.processQueue();

        expect(bcast.callCount).to.equal(2);
        expect(readQueue(pub.queuePath)).to.have.length(1);
        expect(rows[0].txid).to.equal('fa'.repeat(32));
    }); });

// ── chain-era v7 mined where it cannot bind (V7R2-ZEROCONF-STRANDED-V7) ──
// A zero-conf request reorged past its v7 leaves that v7 mined BEFORE the re-mined
// request, which the indexer ignores; the sweep must re-publish the identical wire.

const hookChainEraStrand = function () { hookAt68170(); nock.cleanAll(); };
const STRAND_HASH = '0f'.repeat(32);

// A pending view carrying the request row the sweep's proof reads.
function pendingWithRow(rid, row) {
    const ids = new Set([rid]);
    Object.defineProperty(ids, 'requestRows', { value: new Map([[rid, row]]) });
    return ids;
}

// A chain-era sweep fixture: one sent v7 marker, one queued entry, one encoder answer.
function strandFixture(rid, opts) {
    opts = opts || {};
    const rows = [{ request_id: rid, txid: opts.txid || 'a1'.repeat(32), sent_at: new Date(),
                    sent_statuses: 'ok', intent_status: null }];
    const pub = makePublisher(MY_PUB, { db: makeMarkerDb(rows, opts.failOn), network: 'regtest' });
    let n = 0;
    const bcast = sinon.stub().callsFake(async () => ({ txid: (++n).toString(16).padStart(2, '0').repeat(32) }));
    const encoder = {
        getTxStatus: sinon.stub().resolves({ status: opts.status || 'chain' }),
        getTxBlock: sinon.stub().resolves({ block_hash: STRAND_HASH, block_height: opts.v7Block || 100,
                                            sync: { committed_height: opts.trackerTip || 102 } })
    };
    pub.setBroadcastHook(bcast);
    pub.setEncoder(encoder);
    const wire = 'ATTEST|7|' + rid;
    writeQueue(pub.queuePath, [{ ts: Date.now() - 10 * 60000, requestId: rid, wire: wire, status: 'ok',
        requestBlock: 1, responsible: [MY_PUB], leaderPubkey: MY_PUB }]);
    return { pub, rows, bcast, encoder, wire };
}

// The BTC indexer's committed block hash at `height`, served `times` times.
function indexerBlockHash(height, hash, times) {
    return nock('http://indexer.local').post('/rpc', b => b.method === 'getblockhashes' && b.params.block_index === height)
        .times(times || 1).reply(200, { result: { block_index: height, block_hash: hash } });
}

describe('AttestationPublisher: chain-era stranded v7', function () { afterEach(hookChainEraStrand); it('re-publishes the identical wire for a v7 mined before its request, then drops it once the request binds', async function () {
        const rid = 'e1'.repeat(32);
        const f = strandFixture(rid);
        indexerBlockHash(100, STRAND_HASH);
        const fetch = sinon.stub(f.pub, 'fetchPendingRequestIds');
        fetch.onFirstCall().resolves(pendingWithRow(rid, { block: 101, deadline: 120, latest: 102 }));
        fetch.onSecondCall().resolves(new Set());

        await f.pub.processQueue();
        expect(f.bcast.calledOnceWithExactly(f.wire, { requestId: rid })).to.equal(true);
        expect(f.rows[0].txid).to.equal('01'.repeat(32));
        expect(readQueue(f.pub.queuePath)).to.have.length(1);

        await f.pub.processQueue();
        expect(f.bcast.callCount).to.equal(1);
        expect(readQueue(f.pub.queuePath)).to.have.length(0);
    }); });

describe('AttestationPublisher: chain-era stranded v7', function () { afterEach(hookChainEraStrand); it('does not re-publish while the marked v7 is still unconfirmed', async function () {
        const rid = 'e2'.repeat(32);
        const f = strandFixture(rid, { status: 'mempool' });
        sinon.stub(f.pub, 'fetchPendingRequestIds').resolves(pendingWithRow(rid, { block: 101, deadline: 120, latest: 102 }));
        await f.pub.processQueue();
        expect(f.encoder.getTxBlock.called).to.equal(false);
        expect(f.bcast.called).to.equal(false);
        expect(readQueue(f.pub.queuePath)).to.have.length(1);
    }); });

describe('AttestationPublisher: chain-era stranded v7', function () { afterEach(hookChainEraStrand); it('does not re-publish a v7 mined after its request block, which binds or was refused on its merits', async function () {
        const rid = 'e3'.repeat(32);
        const f = strandFixture(rid, { v7Block: 102, trackerTip: 103 });
        indexerBlockHash(102, STRAND_HASH);
        sinon.stub(f.pub, 'fetchPendingRequestIds').resolves(pendingWithRow(rid, { block: 101, deadline: 120, latest: 103 }));
        await f.pub.processQueue();
        expect(f.bcast.called).to.equal(false);
        expect(readQueue(f.pub.queuePath)).to.have.length(1);
    }); });

describe('AttestationPublisher: chain-era stranded v7', function () { afterEach(hookChainEraStrand); it('waits for one indexer block on top of the request block before re-publishing', async function () {
        const rid = 'e4'.repeat(32);
        const f = strandFixture(rid, { trackerTip: 101 });
        sinon.stub(f.pub, 'fetchPendingRequestIds').resolves(pendingWithRow(rid, { block: 101, deadline: 120, latest: 101 }));
        await f.pub.processQueue();
        expect(f.bcast.called).to.equal(false);
    }); });

describe('AttestationPublisher: chain-era stranded v7', function () { afterEach(hookChainEraStrand); it('does not re-publish once the deadline leaves no block for a new v7', async function () {
        const rid = 'e5'.repeat(32);
        const f = strandFixture(rid, { trackerTip: 120 });
        indexerBlockHash(100, STRAND_HASH);
        sinon.stub(f.pub, 'fetchPendingRequestIds').resolves(pendingWithRow(rid, { block: 101, deadline: 120, latest: 119 }));
        await f.pub.processQueue();
        expect(f.bcast.called).to.equal(false);
        expect(readQueue(f.pub.queuePath)).to.have.length(1);
    }); });

describe('AttestationPublisher: chain-era stranded v7', function () { afterEach(hookChainEraStrand); it('does not re-publish when the indexer holds a different block at the v7 height', async function () {
        const rid = 'e6'.repeat(32);
        const f = strandFixture(rid);
        indexerBlockHash(100, '1e'.repeat(32));
        sinon.stub(f.pub, 'fetchPendingRequestIds').resolves(pendingWithRow(rid, { block: 101, deadline: 120, latest: 102 }));
        await f.pub.processQueue();
        expect(f.bcast.called).to.equal(false);
    }); });

describe('AttestationPublisher: chain-era stranded v7', function () { afterEach(hookChainEraStrand); it('does not re-publish after the request is fulfilled or expired', async function () {
        const rid = 'e7'.repeat(32);
        const f = strandFixture(rid);
        sinon.stub(f.pub, 'fetchPendingRequestIds').resolves(new Set());
        await f.pub.processQueue();
        expect(f.encoder.getTxStatus.called).to.equal(false);
        expect(f.bcast.called).to.equal(false);
        expect(readQueue(f.pub.queuePath)).to.have.length(0);
    }); });

describe('AttestationPublisher: chain-era stranded v7', function () { afterEach(hookChainEraStrand); it('bounds re-publishes per request even when every pass proves a fresh stranded v7', async function () {
        const rid = 'e8'.repeat(32);
        const f = strandFixture(rid);
        indexerBlockHash(100, STRAND_HASH, 10);
        sinon.stub(f.pub, 'fetchPendingRequestIds').resolves(pendingWithRow(rid, { block: 101, deadline: 120, latest: 102 }));
        for (let pass = 0; pass < 5; pass++) await f.pub.processQueue();
        expect(f.bcast.callCount).to.equal(3);
        expect(readQueue(f.pub.queuePath)).to.have.length(1);
    }); });

describe('AttestationPublisher: chain-era stranded v7', function () { afterEach(hookChainEraStrand); it('never re-publishes twice from the same marked txid when the marker write fails', async function () {
        const rid = 'e9'.repeat(32);
        const f = strandFixture(rid, { failOn: /^UPDATE/ });
        indexerBlockHash(100, STRAND_HASH, 10);
        sinon.stub(f.pub, 'fetchPendingRequestIds').resolves(pendingWithRow(rid, { block: 101, deadline: 120, latest: 102 }));
        await f.pub.processQueue();
        await f.pub.processQueue();
        expect(f.rows[0].txid).to.equal('a1'.repeat(32));
        expect(f.bcast.callCount).to.equal(1);
    }); });
}
