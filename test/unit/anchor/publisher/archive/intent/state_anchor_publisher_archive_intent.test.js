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

// Durable at-most-once for the ARCHIVE spend, the twin of the checkpoint marker
// pinned in StateAnchorPublisher.anchor-intent.test.js.
//
// publishArchive broadcasts a v1 head plus N v2 chunks and only afterwards stamps the
// source rows. The mined-state lookup keys on the CRC, which commits to batch_seq, so a
// redraw cannot find the old head. The intent now saves the original lookup identity,
// chunks and row ids so a restart finishes that seq before drawing another.
//
// These pin the per-network hold, the arm-before-send ordering, durable recovery, the
// settle-on-completion release, and the definitive-versus-ambiguous withdrawal split.

const { expect }           = require('chai');
const {
    BLOCK, ARCHIVE_ROWS, DB_METHODS, noUtxosNeverSent, mkDb, mkPub, mkRound,
    seedSavedIntent, prepareResume, sqlHits, live
} = require('./helpers/archive_intent_harness.js');

// A pre-send failure as the built-in pipeline reports it: tagged neverSent.
describe('StateAnchorPublisher: durable at-most-once archive intent', function () {

    registerArchiveMarkerTests();
    registerArchiveStartTests();
    registerArchivePublishTests();
    registerArchiveCrashTests();
});

function registerArchiveMarkerTests() {

    describe('marker statements', function () {
        it('arms an unsent intent without clearing a sent outcome in the upsert race', async function () {
            const db = mkDb();
            await mkPub(db).pub.recordArchiveIntent('regtest', 7);
            const q = sqlHits(db, 'INSERT INTO anchor_published_archives')[0];
            expect(q.sql).to.contain('intent_at = IF(sent_at IS NULL, CURRENT_TIMESTAMP, intent_at)');
            expect(q.sql).to.contain('txid = IF(sent_at IS NULL, NULL, txid)');
            expect(q.sql).to.contain('settled_at = IF(sent_at IS NULL, NULL, settled_at)');
            expect(q.sql).to.contain('resume_json = IF(sent_at IS NULL, VALUES(resume_json), resume_json)');
            expect(q.params).to.deep.equal(['regtest', 7, null, null]);
        });

        it('reads only UNSETTLED intents for the network, newest first', async function () {
            const db = mkDb({ archives: [
                live({ batch_seq: 1, intent_at: new Date(Date.now() - 9000), settled_at: new Date() }),   // finished
                live({ batch_seq: 2, intent_at: new Date(Date.now() - 5000) }),                           // in flight
                live({ batch_seq: 9, network: 'mainnet' })                                                // other network
            ] });
            const got = await mkPub(db).pub.getLiveArchiveIntent('regtest');
            expect(got.batch_seq).to.equal(2);
            expect(sqlHits(db, 'FROM anchor_published_archives')[0].sql).to.contain('settled_at IS NULL');
        });

        it('settles only a marker whose broadcast actually returned', async function () {
            const db = mkDb();
            await mkPub(db).pub.settleArchiveIntent('regtest', 7);
            expect(sqlHits(db, 'UPDATE anchor_published_archives SET settled_at')[0].sql).to.contain('AND sent_at IS NOT NULL');
        });

        it('withdraws only an unconfirmed intent, never a confirmed marker', async function () {
            const db = mkDb();
            await mkPub(db).pub.withdrawArchiveIntent('regtest', 7);
            expect(sqlHits(db, 'DELETE FROM anchor_published_archives')[0].sql).to.contain('AND sent_at IS NULL');
        });

        it('never throws out of the post-send writes: the fee is already spent and the intent still holds', async function () {
            const { pub } = mkPub({ ...DB_METHODS, async doQuery(){ throw new Error('db down'); } });
            await pub.markArchiveSent('regtest', 7, 'tx-1');
            await pub.settleArchiveIntent('regtest', 7);
            await pub.withdrawArchiveIntent('regtest', 7);
        });

        it('propagates a read failure so the caller fails closed', async function () {
            const { pub } = mkPub(mkDb({ failArchiveReads: true }));
            let threw = false;
            try { await pub.getLiveArchiveIntent('regtest'); } catch(e){ threw = true; }
            expect(threw).to.equal(true);
        });
    });
}

function registerArchiveStartTests() {

    describe('startArchiveRound', function () {
        // flush() hands over whatever hub.resolveBtcLatestBlock() returned, and that is
        // null on a stale pushed tip, an over-lag indexer, or a failed RPC. A non-finite
        // block makes getActiveOraclePublishPubkeys take its block-UNPINNED branch (the
        // per-hub gossip registry, scoped by its own contract to the coarse sender
        // pre-filter), so the round would elect over a set that differs hub to hub on a
        // path that spends real DOGE. Defer instead, and do it before the resolver is
        // consulted at all.
        for (const bad of [null, undefined, NaN]) {
            it('defers the round on an unresolved BTC tip (' + String(bad) + ') without electing', async function () {
                const db = mkDb({ rows: ARCHIVE_ROWS });
                const { pub, identity } = mkPub(db);
                let elections = 0;
                pub.getActiveOraclePublishPubkeys = async () => {
                    elections++;
                    return [identity.getPubkeyHex().toLowerCase()];
                };
                let broadcasts = 0;
                const out = await pub.startArchiveRound(
                    { broadcastFn: async () => { broadcasts++; return { txid: 'fresh' }; } }, bad);
                expect(out, 'an unresolved tip must defer, like the empty-set case').to.equal('none');
                expect(elections, 'the unpinned election set was never resolved').to.equal(0);
                expect(broadcasts, 'no DOGE spent on an unpinned election').to.equal(0);
                expect(sqlHits(db, 'COALESCE(GREATEST(')).to.have.length(0);   // no seq drawn
            });
        }

        registerArchiveStartOutcomeTests();
    });
}

function registerArchiveStartOutcomeTests() {

    it('still elects and draws a seq on a finite tip (the guard is not a blanket stop)', async function () {
            const db = mkDb({ rows: ARCHIVE_ROWS });
            const { pub, identity } = mkPub(db);
            let elections = 0;
            pub.getActiveOraclePublishPubkeys = async () => {
                elections++;
                return [identity.getPubkeyHex().toLowerCase()];
            };
            await pub.startArchiveRound({ broadcastFn: async () => ({ txid: 'fresh' }) }, BLOCK);
            expect(elections, 'a finite tip still resolves the election set').to.be.greaterThan(0);
            expect(sqlHits(db, 'COALESCE(GREATEST(')).to.have.length(1);
        });

        it('holds the round while an unsettled intent survives, before a batch seq is even drawn', async function () {
            const db = mkDb({ rows: ARCHIVE_ROWS, archives: [live({ txid: 'earlier-v1' })] });
            const { pub } = mkPub(db);
            let broadcasts = 0;
            const out = await pub.startArchiveRound({ broadcastFn: async () => { broadcasts++; return { txid: 'fresh' }; } }, BLOCK);
            expect(out).to.equal('intent_held');
            expect(broadcasts).to.equal(0);
            expect(sqlHits(db, 'COALESCE(GREATEST(')).to.have.length(0);   // no seq drawn, no co-sign round opened
        });

        it('keeps holding past the TTL while nothing shows what became of the head', async function () {
            const db = mkDb({ rows: ARCHIVE_ROWS, archives: [live({ intent_at: new Date(Date.now() - 60000) })] });
            const { pub } = mkPub(db);
            pub.anchorIntentTtlMs = 1000;
            const out = await pub.startArchiveRound({ broadcastFn: async () => ({ txid: 'fresh' }) }, BLOCK);
            expect(out).to.equal('intent_held');
            expect(sqlHits(db, 'COALESCE(GREATEST(')).to.have.length(0);
            expect(pub.getAnchorStats().archiveHold).to.include({ batchSeq: 3, reason: 'search_failed', needsOperator: true });
        });

        it('proceeds when the only marker for the network is settled', async function () {
            const db = mkDb({ rows: ARCHIVE_ROWS, archives: [live({ sent_at: new Date(), settled_at: new Date() })] });
            const { pub } = mkPub(db);
            const out = await pub.startArchiveRound({ broadcastFn: async () => ({ txid: 'fresh' }) }, BLOCK);
            expect(out).to.not.equal('intent_held');
            expect(sqlHits(db, 'COALESCE(GREATEST(')).to.have.length(1);
        });

        it('ignores an unsettled intent belonging to another network', async function () {
            const db = mkDb({ rows: ARCHIVE_ROWS, archives: [live({ network: 'mainnet' })] });
            const { pub } = mkPub(db);
            const out = await pub.startArchiveRound({ broadcastFn: async () => ({ txid: 'fresh' }) }, BLOCK);
            expect(out).to.not.equal('intent_held');
        });
}

function registerArchivePublishTests() {
    describe('publishArchive', function () {
        it('arms intent BEFORE the v1 send, confirms it after, and settles once the back-fill lands', async function () {
            const db = mkDb({ rows: ARCHIVE_ROWS });
            const { pub, identity } = mkPub(db);
            let armedBeforeSend = false;
            const round = mkRound(pub, identity, async () => {
                armedBeforeSend = armedBeforeSend || sqlHits(db, 'INSERT INTO anchor_published_archives').length === 1;
                return { txid: 'v1-tx' };
            }, 7);
            await pub.publishArchive(round);
            expect(armedBeforeSend, 'intent armed before money could move').to.equal(true);
            expect(sqlHits(db, 'UPDATE anchor_published_archives SET txid')).to.have.length(1);
            expect(db.archives[0].settled_at, 'window closed once bookkeeping landed').to.not.equal(null);
        });

        it('leaves the intent UNSETTLED when the v1 broadcast returned no txid (not proof nothing was sent)', async function () {
            const db = mkDb({ rows: ARCHIVE_ROWS });
            const { pub, identity } = mkPub(db);
            await pub.publishArchive(mkRound(pub, identity, async () => ({ txid: null }), 7));
            expect(sqlHits(db, 'UPDATE anchor_published_archives SET settled_at')).to.have.length(0);
            expect(db.archives[0].settled_at == null).to.equal(true);
        });

        it('withdraws the intent when the send definitively never went out', async function () {
            const db = mkDb({ rows: ARCHIVE_ROWS });
            const { pub, identity } = mkPub(db);
            let threw = false;
            try {
                await pub.publishArchive(mkRound(pub, identity, async () => { throw noUtxosNeverSent(); }, 7));
            } catch(e){ threw = true; }
            expect(threw).to.equal(true);
            expect(sqlHits(db, 'DELETE FROM anchor_published_archives')).to.have.length(1);
            expect(db.archives).to.have.length(0);
        });

        it('KEEPS the intent after an ambiguous send, which is the case the marker exists for', async function () {
            const db = mkDb({ rows: ARCHIVE_ROWS });
            const { pub, identity } = mkPub(db);
            try {
                await pub.publishArchive(mkRound(pub, identity, async () => {
                    const e = new Error('socket hang up'); e.anchorAmbiguousSend = true; throw e;
                }, 7));
            } catch(e){ /* deferred to a later flush */ }
            expect(sqlHits(db, 'DELETE FROM anchor_published_archives')).to.have.length(0);
            expect(db.archives).to.have.length(1);
            expect(db.archives[0].settled_at == null).to.equal(true);
        });

        it('refuses to publish (and back-fills nothing) when an earlier round\'s intent survives', async function () {
            const db = mkDb({ rows: ARCHIVE_ROWS, archives: [live({ batch_seq: 3, sent_at: new Date(), txid: 'earlier-v1' })] });
            const { pub, identity } = mkPub(db);
            let broadcasts = 0;
            const out = await pub.publishArchive(mkRound(pub, identity, async () => { broadcasts++; return { txid: 'fresh' }; }, 7));
            expect(out).to.equal('intent_held');
            expect(broadcasts).to.equal(0);
            expect(sqlHits(db, 'UPDATE cross_chain_matches SET batch_seq')).to.have.length(0);
        });
    });
}

function registerArchiveCrashTests() {
    // The accepted-but-unacked window end to end: the process dies
    // before backfillBatch, and the next flush must NOT rebuild and re-pay.
    describe('crash after an accepted archive send', function () {
        registerArchiveCrashStartCases();
        registerArchiveCrashOutcomeCases();
    });
}

function registerArchiveCrashStartCases(){
    registerAmbiguousRestartCase();
    registerSavedBatchResumeCase();
}

function registerAmbiguousRestartCase(){
        it('does not rebuild and re-broadcast the batch on the next flush', async function () {
            const db = mkDb({ rows: ARCHIVE_ROWS });
            const { pub, identity } = mkPub(db);
            let broadcasts = 0;
            try {
                await pub.publishArchive(mkRound(pub, identity, async () => {
                    broadcasts++;
                    const e = new Error('socket hang up mid-send'); e.anchorAmbiguousSend = true; throw e;
                }, 7));
            } catch(e){ /* the round dies here, exactly as a crash would */ }
            expect(broadcasts).to.equal(1);

            // Restart: fresh publisher, same durable DB, same still-pending rows.
            const restarted = mkPub(db).pub;
            const out = await restarted.startArchiveRound({ broadcastFn: async () => { broadcasts++; return { txid: 'second-fee' }; } }, BLOCK);
            expect(out).to.equal('intent_held');
            expect(broadcasts, 'no second archive was paid for').to.equal(1);
        });
}

function registerSavedBatchResumeCase(){
        it('resumes the saved batch after TTL without redrawing or publishing a second head', async function () {
            const db = mkDb({ rows: ARCHIVE_ROWS });
            const first = mkPub(db);
            const sent = [];
            const round = mkRound(first.pub, first.identity, async payload => {
                sent.push(payload);
                return { txid: 'first-head' };
            }, 7, ['head-body', 'chunk-one', 'chunk-two']);
            first.pub.broadcastArchiveChunks = async () => { throw new Error('process stopped after head'); };
            try { await first.pub.publishArchive(round); } catch(e){ /* restart below */ }
            expect(sent).to.have.length(1);
            expect(db.archives[0].resume_json).to.be.a('string');
            db.archives[0].intent_at = new Date(Date.now() - 60000);

            const restarted = mkPub(db).pub;
            restarted.anchorIntentTtlMs = 1;
            restarted.dogeAddress = 'Dpub1';
            restarted.indexers = { DOGE: { url: 'http://indexer.invalid' } };
            let lookups = 0;
            restarted.indexerCall = async (coin, method, params) => {
                expect(coin).to.equal('DOGE');
                expect(method).to.equal('getarchiveanchor');
                if(params.batch_crc32 !== 'deadbeef') return { exists: false };
                lookups++;
                if(lookups > 1) throw new Error('indexer became unavailable after the resume snapshot');
                return {
                    exists: true, status: 'valid', txid: 'first-head', match_batch_seq: 7,
                    total_chunks: 3, chunks_present: [0, 1]
                };
            };
            const resumedSends = [];
            const outcome = await restarted.startArchiveRound({ broadcastFn: async payload => {
                resumedSends.push(payload);
                return { txid: 'chunk-' + resumedSends.length };
            } }, BLOCK);

            expect(outcome).to.equal('published');
            expect(resumedSends).to.have.length(1);
            expect(String(resumedSends[0])).to.match(/^ANCHOR\|2\|7\|2\|/);
            expect(sqlHits(db, 'COALESCE(GREATEST('), 'resume happens before a fresh seq is drawn').to.have.length(0);
            expect(db.archives[0].settled_at).to.not.equal(null);
        });
}

function registerArchiveCrashOutcomeCases(){
    registerUndeterminedResumeCase();
    registerAbsentResumeCase();
    registerInvalidResumeCase();
}

function registerUndeterminedResumeCase(){
        it('holds an expired saved batch when its chain lookup is undetermined', async function () {
            const db = mkDb({ rows: ARCHIVE_ROWS });
            const first = mkPub(db);
            const round = mkRound(first.pub, first.identity, async () => ({ txid: 'first-head' }),
                                  7, ['head-body', 'chunk-one']);
            first.pub.broadcastArchiveChunks = async () => { throw new Error('process stopped after head'); };
            try { await first.pub.publishArchive(round); } catch(e){ /* restart below */ }
            db.archives[0].intent_at = new Date(Date.now() - 60000);

            const restarted = mkPub(db).pub;
            restarted.anchorIntentTtlMs = 1;
            restarted.dogeAddress = 'Dpub1';
            restarted.indexers = { DOGE: { url: 'http://indexer.invalid' } };
            restarted.indexerCall = async () => { throw new Error('indexer offline'); };
            let broadcasts = 0;
            const outcome = await restarted.startArchiveRound({ broadcastFn: async () => {
                broadcasts++;
                return { txid: 'must-not-send' };
            } }, BLOCK);

            expect(outcome).to.equal('intent_held');
            expect(broadcasts).to.equal(0);
            expect(sqlHits(db, 'COALESCE(GREATEST('), 'no redraw while identity is unreadable').to.have.length(0);
            expect(db.archives[0].settled_at).to.equal(null);
        });
}

function registerAbsentResumeCase(){
        it('holds a saved intent when the indexer shows no mined head, which proves nothing', async function () {
            const { db, marker } = await seedSavedIntent();
            const restarted = mkPub(db).pub;
            restarted.dogeAddress = 'Dpub1';
            restarted.indexers = { DOGE: { url: 'http://indexer.invalid' } };
            restarted.indexerCall = async () => ({ exists: false });
            let broadcasts = 0;

            const outcome = await restarted.resumeArchiveIntent(marker, { broadcastFn: async () => {
                broadcasts++;
                return { txid: 'must-not-send' };
            } });

            expect(outcome).to.equal('held');
            expect(broadcasts).to.equal(0);
            expect(db.archives).to.have.length(1);
            expect(db.archives[0].settled_at).to.equal(null);
        });
}

function registerInvalidResumeCase(){
        it('settles an invalid saved head as partial without publishing its chunks', async function () {
            const { db, marker } = await seedSavedIntent(['head-body', 'chunk-one', 'chunk-two']);
            const restarted = mkPub(db).pub;
            restarted.dogeAddress = 'Dpub1';
            restarted.indexers = { DOGE: { url: 'http://indexer.invalid' } };
            restarted.indexerCall = async () => ({
                exists: true, status: 'invalid: wrapper quorum', txid: 'first-head',
                match_batch_seq: 7, total_chunks: 3, chunks_present: [0]
            });
            let broadcasts = 0;

            const outcome = await restarted.resumeArchiveIntent(marker, { broadcastFn: async () => {
                broadcasts++;
                return { txid: 'must-not-send' };
            } });

            expect(outcome).to.equal('resumed');
            expect(broadcasts).to.equal(0);
            const backfill = sqlHits(db, 'UPDATE cross_chain_matches SET batch_seq')[0];
            expect(backfill.params).to.include('__partial__');
            expect(db.archives[0].settled_at).to.not.equal(null);
        });
}
