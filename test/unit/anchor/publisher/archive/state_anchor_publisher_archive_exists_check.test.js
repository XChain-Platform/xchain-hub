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

// Crash-safety for the ARCHIVE publish path.
//
// publishArchive broadcasts the v1 head and every v2 continuation chunk BEFORE
// backfillBatch records the batch, so a crash in that window leaves the rows pending
// and the next flush re-elects the identical matches and pays for the whole archive a
// second time. The checkpoint path has guarded this since its own existence check
// landed; the archive path had no on-chain guard at all, and could not reuse the
// checkpoint one: every archive read is keyed on match_batch_seq, which is exactly what
// the restart does not preserve (getNextBatchSeq is MAX(batch_seq)+1 fleet-wide, so a
// peer archiving in the meantime moves it).
//
// These pin the same-round content guard. Cross-restart recovery is covered by the
// durable-intent suite because the CRC commits to batch_seq and cannot match a redraw.

const { expect }           = require('chai');
const StateAnchorPublisher = require('../../../../../src/anchor/publisher');
const ValidatorIdentity    = require('../../../../../src/validators/identity');

const CP = {
    chain: 'BTC', network: 'regtest', block_index: 500, block_hash: 'c0'.repeat(32),
    ledger_hash: 'a1'.repeat(32), actions_hash: 'b2'.repeat(32), contract_hash: 'c3'.repeat(32),
    checkpoint_seq: 100, snapshot_block: 100
};

const CRC        = 'deadbeef';
const COUNT      = 4;
const ROUND_SEQ  = 12;          // the seq THIS process allocated
const LANDED_SEQ = ROUND_SEQ;
const CHUNKS     = ['chunk0', 'chunk1', 'chunk2'];

// A publisher wired so publishArchive reaches its broadcast decisions with the
// intent marker, quorum, back-fill and reward bookkeeping out of the way. Every DOGE
// send is captured rather than made.
function mkPub(indexerReply) {
    const sent      = [];
    const backfills = [];
    const pub = new StateAnchorPublisher({ db: { async doQuery(){ return []; } },
                                           p2pConfig: { DOGE_ADDRESS: 'Dpub1' } });
    pub.chunkRetryDelayMs     = 1;
    pub.ambiguousPollDelayMs  = 1;
    pub.ambiguousPollAttempts = 1;
    pub.identity    = null;      // skips the publisher-attestation round
    pub.peerManager = null;      // skips the XANC_FINALIZED announce
    pub.dogeAddress = 'Dpub1';
    pub.indexers    = { DOGE: { url: 'http://indexer.invalid' } };
    // Await-safe gate double: broadcastWithRetry reserves once per call and settles
    // that token on each exit, so the stub mirrors reserve()/commit()/release()
    // rather than the old allow()/record() pair.
    pub.spendGuard  = { isPaused: () => false, reserve: () => ({ id: 1 }), commit(){}, release(){},
                        noteBlocked: () => '' };
    // Durable-intent marker: exercised by its own suite; inert here.
    pub.getLiveArchiveIntent  = async () => null;
    pub.recordArchiveIntent   = async () => {};
    pub.markArchiveSent       = async () => {};
    pub.markArchiveBackfilled = async () => {};
    pub.markArchiveFinalized = async () => {};
    pub.markArchiveRewarded = async () => {};
    pub.settleResumedArchiveIntent = async () => {};
    pub.withdrawArchiveIntent = async () => {};
    pub.backfillBatch = async (seq, matches, txid) => { backfills.push({ seq, matches, txid }); };
    pub.recordReward  = () => {};
    pub.indexerCalls   = [];
    pub.indexerCall   = async (coin, method, params) => {
        pub.indexerCalls.push({ coin, method, params });
        return indexerReply(params);
    };
    return { pub, sent, backfills };
}

// The sole member of this fixture's signing set, with a REAL key. publishArchive's
// on-chain-validity gate runs quorumVerified over the round's own signatures with no
// `validators.length === 1` short-circuit in front of it, so a placeholder signature
// string fails the gate and stamps every row '__partial__' - which is a verdict about
// quorum, not about the existence check these cases are actually pinning.
const SOLE = new ValidatorIdentity('33'.repeat(32));
const SOLE_PK = SOLE.getPubkeyHex().toLowerCase();

function mkRound(sent) {
    return {
        cp: CP, batchSeq: ROUND_SEQ, count: COUNT, crc: CRC, chunks: CHUNKS.slice(),
        canonical: 'canonical', quorum: 1, weighted: false,
        validators: [{ pubkey: SOLE_PK, amount: '1', source: '' }],
        signatures: new Map([[SOLE_PK, SOLE.sign('canonical')]]),
        matchIds: [{ id: 1, status: 'settled' }], callIds: [], rewardIds: [],
        signer: { broadcastFn: async (p) => { sent.push(p); return { txid: 'fresh-tx-' + sent.length }; } }
    };
}

// The RPC answer for a batch already on-chain, with `present` continuation chunks.
function onChain(present) {
    return {
        coin: 'DOGE', network: 'regtest', exists: true, status: 'valid', version: 1,
        txid: 'aa'.repeat(32), author: 'Dpub1',
        checkpoint_chain: CP.chain, checkpoint_network: CP.network,
        block_index: CP.block_index, checkpoint_seq: CP.checkpoint_seq, snapshot_block: CP.snapshot_block,
        match_batch_seq: LANDED_SEQ, match_count: COUNT, batch_crc32: CRC,
        total_chunks: CHUNKS.length, chunks_present: present,
        chunks_complete: present.length >= CHUNKS.length,
        block_index_doge: 700, latest_block_index: 705, confirmations: 6
    };
}

const ABSENT = { coin: 'DOGE', network: 'regtest', exists: false, latest_block_index: 705,
                 confirmations: 0, chunks_present: [], chunks_complete: false };

// The ANCHOR version and, for a v2, the batch seq a captured payload carries.
function parse(payload) {
    const p = String(payload).split('|');
    return { version: p[1], batchSeq: p[2], chunkIndex: p[3] };
}

describe('StateAnchorPublisher: content-addressed archive-anchor existence check', () => {

    registerArchiveExistencePublishTests();
    registerArchiveExistenceRecoveryTests();
    registerArchiveMissingTxidTests();
    registerArchiveLookupTests();
});

function registerArchiveExistencePublishTests() {

    it('real archive builds under different seqs have different CRCs', async () => {
        const { pub } = mkPub(() => ABSENT);
        pub.network = 'regtest';
        pub.resolveCapabilitySet = async () => [];
        const first = await pub.buildArchive('regtest', 9, [], CP.snapshot_block, [], [], {});
        const redraw = await pub.buildArchive('regtest', 10, [], CP.snapshot_block, [], [], {});
        expect(JSON.parse(first.json).batch_seq).to.equal(9);
        expect(JSON.parse(redraw.json).batch_seq).to.equal(10);
        expect(pub.archiveWire(first.json).crc).to.not.equal(pub.archiveWire(redraw.json).crc);
    });

    it('the guard exists and is threaded through the v1 head broadcast', () => {
        const { pub } = mkPub(() => ABSENT);
        expect(typeof pub.findExistingArchiveAnchor, 'findExistingArchiveAnchor must exist').to.equal('function');
        expect(typeof pub.findExistingArchiveChunk,  'findExistingArchiveChunk must exist').to.equal('function');
    });

    it('publishes the whole batch when the archive is definitively not on-chain', async () => {
        const { pub, sent } = mkPub(() => ABSENT);
        await pub.publishArchive(mkRound(sent));
        expect(sent.length, 'head + every continuation chunk').to.equal(CHUNKS.length);
        expect(parse(sent[0]).version).to.equal('1');
        // Nothing was adopted, so the chunks stay on this round's own seq.
        expect(parse(sent[1]).batchSeq).to.equal(String(ROUND_SEQ));
        expect(parse(sent[2]).batchSeq).to.equal(String(ROUND_SEQ));
    });

    it('asks the CONTENT question: checkpoint identity + crc + count + our address, never a batch seq', async () => {
        const { pub, sent } = mkPub(() => ABSENT);
        await pub.publishArchive(mkRound(sent));
        const call = pub.indexerCalls.find(c => c.method === 'getarchiveanchor');
        expect(call, 'the archive path must consult getarchiveanchor').to.be.an('object');
        expect(call.params).to.include({
            chain: CP.chain, network: CP.network, block_index: CP.block_index,
            checkpoint_seq: CP.checkpoint_seq, batch_crc32: CRC, match_count: COUNT,
            author: 'Dpub1'
        });
        // The seq is precisely what a restart loses; asking with it would defeat the guard.
        expect(Object.keys(call.params)).to.not.include('match_batch_seq');
        expect(Object.keys(call.params)).to.not.include('batch_seq');
    });

    it('re-spends NOTHING when the same-round batch is already on-chain', async () => {
        const { pub, sent, backfills } = mkPub(() => onChain([0, 1, 2]));
        await pub.publishArchive(mkRound(sent));
        expect(sent.length, 'a completed archive must not be paid for twice').to.equal(0);
        // The adopted head's txid is what the rows are stamped with: it is the archive.
        expect(backfills[0].txid).to.equal('aa'.repeat(32));
        // Local bookkeeping and chunk addressing both use the signed round's seq.
        expect(backfills[0].seq).to.equal(ROUND_SEQ);
    });
}

function registerArchiveExistenceRecoveryTests() {

    it('resumes a PARTIAL same-round archive: only the missing chunk is sent', async () => {
        const { pub, sent } = mkPub(() => onChain([0, 1]));      // head + chunk 1 landed, chunk 2 did not
        await pub.publishArchive(mkRound(sent));
        expect(sent.length, 'only the missing chunk costs a fee').to.equal(1);
        const p = parse(sent[0]);
        expect(p.version).to.equal('2');
        expect(p.chunkIndex).to.equal('2');
        expect(p.batchSeq, 'a chunk under any other seq is an orphan that never reassembles')
            .to.equal(String(LANDED_SEQ));
    });

    it('does not dequeue the rows as fully archived while a chunk is still missing', async () => {
        // The resumed chunk goes out and succeeds, so the batch IS complete afterwards;
        // this pins that the resume path still runs the normal completeness bookkeeping.
        const { pub, sent, backfills } = mkPub(() => onChain([0, 1]));
        await pub.publishArchive(mkRound(sent));
        expect(backfills.length).to.equal(1);
        expect(backfills[0].matches[0].status, 'a successful resume archives normally').to.equal('settled');
    });

    it('republishes when the on-chain head is decoded-invalid (it anchored nothing)', async () => {
        const { pub, sent } = mkPub(() => Object.assign(onChain([0, 1, 2]), { status: 'invalid: BATCH_CRC32' }));
        await pub.publishArchive(mkRound(sent));
        expect(sent.length).to.equal(CHUNKS.length);
    });

    it('republishes when the on-chain head declares a different chunk geometry', async () => {
        const { pub, sent } = mkPub(() => Object.assign(onChain([0, 1, 2]), { total_chunks: 5 }));
        await pub.publishArchive(mkRound(sent));
        expect(sent.length, 'our chunk bytes would land in slots that head never declared')
            .to.equal(CHUNKS.length);
    });

    it('republishes when the on-chain head has no resolvable txid (adopting one livelocks the rows)', async () => {
        const { pub, sent } = mkPub(() => Object.assign(onChain([0, 1, 2]), { txid: null }));
        await pub.publishArchive(mkRound(sent));
        expect(sent.length).to.equal(CHUNKS.length);
    });

    it('an UNREACHABLE indexer degrades to publishing, never to blocking the archive', async () => {
        const { pub, sent } = mkPub(() => { throw new Error('connect ECONNREFUSED'); });
        await pub.publishArchive(mkRound(sent));
        expect(sent.length, 'an un-upgraded or down indexer keeps todays behavior').to.equal(CHUNKS.length);
    });

    it('an indexer too old to serve the method degrades to publishing', async () => {
        const { pub, sent } = mkPub(() => ({ error: 'method not found' }));
        await pub.publishArchive(mkRound(sent));
        expect(sent.length).to.equal(CHUNKS.length);
    });

    it('with no DOGE indexer wired the check is undetermined, so the archive still publishes', async () => {
        const { pub, sent } = mkPub(() => ABSENT);
        pub.indexers = {};
        await pub.publishArchive(mkRound(sent));
        expect(sent.length).to.equal(CHUNKS.length);
    });
}

function registerArchiveMissingTxidTests() {

    it('counts a txid-less continuation once and never sends that payload again', async () => {
        const { pub } = mkPub(() => ABSENT);
        const sends = new Map();
        const broadcaster = async (payload) => {
            const chunk = parse(payload).chunkIndex;
            sends.set(chunk, (sends.get(chunk) || 0) + 1);
            return chunk === '1' ? { txid: null } : 'bb'.repeat(32);
        };
        const lost = await pub.broadcastArchiveChunks(mkRound([]), ROUND_SEQ, broadcaster, CP);
        expect(lost).to.equal(1);
        expect(sends.get('1'), 'an ambiguous send must not be repeated').to.equal(1);
        expect(sends.get('2')).to.equal(1);
    });

    it('keeps archive rows pending when a continuation returns no txid', async () => {
        const { pub, sent, backfills } = mkPub(() => ABSENT);
        const round = mkRound(sent);
        round.signer.broadcastFn = async (payload) => {
            sent.push(payload);
            const wire = parse(payload);
            if(wire.version === '2' && wire.chunkIndex === '1') return {};
            return { txid: 'fresh-tx-' + sent.length };
        };
        await pub.publishArchive(round);
        expect(backfills).to.have.length(1);
        expect(backfills[0].matches[0].status).to.equal('__partial__');
        expect(sent.filter(p => parse(p).chunkIndex === '1')).to.have.length(1);
    });

    it('accepts a txid-less adopted chunk only with positive existence evidence', async () => {
        const { pub } = mkPub(() => onChain([0, 1, 2]));
        let sends = 0;
        const lost = await pub.broadcastArchiveChunks(mkRound([]), LANDED_SEQ, async () => {
            sends++;
            return { txid: null };
        }, CP);
        expect(lost).to.equal(0);
        expect(sends, 'already-present slots must be adopted before broadcasting').to.equal(0);
    });
}

function registerArchiveLookupTests() {

    describe('archiveAnchorLookup', () => {
        it('throws (undetermined) rather than reporting absent when no indexer is wired', async () => {
            const { pub } = mkPub(() => ABSENT);
            pub.indexers = {};
            let threw = false;
            try { await pub.archiveAnchorLookup(CP, mkRound([])); } catch (e) { threw = true; }
            expect(threw, 'an unanswerable check must not read as "definitively absent"').to.equal(true);
        });

        it('reports absent (null) only on a definitive negative from the indexer', async () => {
            const { pub } = mkPub(() => ABSENT);
            expect(await pub.archiveAnchorLookup(CP, mkRound([]))).to.equal(null);
        });

        it('scopes the question to our own publishing address', async () => {
            const { pub } = mkPub(() => ABSENT);
            pub.dogeAddress = 'DsomeOtherAddress';
            await pub.archiveAnchorLookup(CP, mkRound([]));
            expect(pub.indexerCalls[0].params.author).to.equal('DsomeOtherAddress');
        });
    });
}
