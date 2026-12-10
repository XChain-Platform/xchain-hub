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

const { expect } = require('chai');
const finalized = require('../../../../../src/anchor/publisher/archive/finalized.js');
const finalizedApply = require('../../../../../src/anchor/publisher/archive/finalized_apply.js');
const observed = require('../../../../../src/anchor/publisher/archive/observed.js');
const backfillIdentity = require('../../../../../src/anchor/publisher/archive/backfill_identity.js');

const TXID = 'cd'.repeat(32);

function quorumRows(){
    return { bridges: [], policies: [], checkpoints: [], prices: [], tombstones: [], lists: [] };
}

function publisher(verdict){
    const pub = Object.assign({}, finalized, observed, backfillIdentity);
    pub.record = { verifyArgs: [], applied: 0, backfilled: 0, deferred: 0 };
    pub.verifyFinalizedArchiveOnChain = async (...args) => {
        pub.record.verifyArgs.push(args);
        return verdict;
    };
    pub.applyFinalized = async () => { pub.record.applied++; };
    pub.backfillBatch = async () => { pub.record.backfilled++; };
    pub.deferFinalized = () => { pub.record.deferred++; };
    return pub;
}

async function stage(pub){
    await pub.stageFinalizedBackfill(
        { batch_seq: 0, txid: TXID, matches: [{ id: 1 }] }, 'pk', [], [], quorumRows());
}

describe('FINALIZED archive head rejected on-chain', function () {
    ['rejected:txid', 'rejected:status', 'rejected:mismatch', 'rejected:version'].forEach(verdict => {
        it('stamps nothing and leaves rows pending on ' + verdict, async function () {
            const pub = publisher(verdict);

            await stage(pub);

            expect(pub.record.applied).to.equal(0);
            expect(pub.record.backfilled).to.equal(0);
            expect(pub.record.deferred).to.equal(0);
        });
    });

    it('verifies the head against the batch seq and txid with the v0 and v2 reject set', async function () {
        const pub = publisher('rejected:txid');

        await stage(pub);

        expect(pub.record.verifyArgs).to.deep.equal([[
            { batch_seq: 0, txid: TXID, matches: [{ id: 1 }] }, 'pk'
        ]]);
    });

    it('still stamps on a verified head', async function () {
        const pub = publisher('verified');

        await stage(pub);

        expect(pub.record.applied).to.equal(1);
        expect(pub.record.backfilled).to.equal(0);
    });

    it('stages partial rows and defers on a shallow head', async function () {
        const pub = publisher('shallow');

        await stage(pub);

        expect(pub.record.applied).to.equal(0);
        expect(pub.record.backfilled).to.equal(1);
        expect(pub.record.deferred).to.equal(1);
    });

    it('stages partial rows and defers when archive chunks are incomplete', async function () {
        const pub = publisher('incomplete:chunks');

        await stage(pub);

        expect(pub.record.applied).to.equal(0);
        expect(pub.record.backfilled).to.equal(1);
        expect(pub.record.deferred).to.equal(1);
    });
});

const CP = { chain: 'BTC', network: 'regtest', block_index: 100, checkpoint_seq: 4 };
const FOLD = {
    batchSeq: 7, sender: 'AA', cp: CP,
    batchCrc32: '1234abcd', matchCount: 2, totalChunks: 3
};

function folded(row, batchSeq = 7){
    const pub = Object.assign({}, observed, {
        _observedArchiveCheckpoints: new Map([[batchSeq, CP]]),
        _observedFoldArchiveKeys: new Map(), dogeConfirmations: 6,
        indexers: { DOGE: { url: 'stub' } }, requests: []
    });
    pub.recordObservedFoldArchiveKey(batchSeq, 'aa', FOLD);
    pub.verifyArchiveIdentityOnChain = async (...args) => {
        pub.wrapperArgs = pub.wrapperArgs || [];
        pub.wrapperArgs.push(args);
        return args[2].version === 1 ? 'absent:other-anchor' : 'verified';
    };
    pub.indexerCall = async (_coin, _method, params) => {
        pub.requests.push(params);
        return row;
    };
    return pub;
}

function head(extra){
    return Object.assign({
        exists: true, status: 'valid', version: 3, txid: TXID,
        match_batch_seq: 7, match_count: 2, batch_crc32: '1234abcd',
        total_chunks: 3, checkpoint_chain: 'BTC', checkpoint_network: 'regtest',
        block_index: 100, checkpoint_seq: 4, confirmations: 6, chunks_complete: true
    }, extra || {});
}

function legacyHead(extra){
    return Object.assign({
        exists: true, status: 'valid', version: 1, txid: TXID,
        match_batch_seq: 99, match_count: 2, batch_crc32: '1234abcd',
        total_chunks: 3, checkpoint_chain: 'BTC', checkpoint_network: 'regtest',
        block_index: 100, checkpoint_seq: 4, confirmations: 6, chunks_complete: true
    }, extra || {});
}

function legacy(row, active = true, withKey = true){
    const keys = withKey ? new Map([[7, new Map([['aa', {
        cp: CP, batch_crc32: '1234abcd', match_count: 2, total_chunks: 3
    }]])]]) : new Map();
    const pub = Object.assign({}, observed, {
        _observedArchiveCheckpoints: new Map([[7, CP]]),
        _observedV1ArchiveKeys: keys,
        dogeConfirmations: 6,
        indexers: { DOGE: { url: 'stub' } },
        requests: []
    });
    pub.verifyArchiveIdentityOnChain = async () => 'verified';
    pub.v1ArchiveContentBindingActive = async () => active;
    pub.indexerCall = async (_coin, method, params) => {
        pub.requests.push([method, params]);
        return row;
    };
    return pub;
}

function registerLegacyArchiveHeadTests(){
    it('preserves checkpoint-only v1 acceptance while the content gate is inactive', async function () {
        const pub = legacy(null, false, false);

        expect(await pub.verifyFinalizedArchiveOnChain(
            { batch_seq: 7, txid: TXID }, 'aa')).to.equal('verified');
        expect(pub.requests).to.deep.equal([]);
    });

    it('requires an authenticated content key when the v1 content gate is active', async function () {
        const pub = legacy(legacyHead(), true, false);

        expect(await pub.verifyFinalizedArchiveOnChain(
            { batch_seq: 7, txid: TXID }, 'aa')).to.equal('rejected:unbound-v1');
        expect(pub.requests).to.deep.equal([]);
    });

    it('accepts a complete matching v1 head without binding its landed batch seq', async function () {
        const pub = legacy(legacyHead());

        expect(await pub.verifyFinalizedArchiveOnChain(
            { batch_seq: 7, txid: TXID }, 'aa')).to.equal('verified');
        expect(pub.requests).to.deep.equal([['getarchiveanchor', {
            chain: 'BTC', network: 'regtest', block_index: 100,
            checkpoint_seq: 4, batch_crc32: '1234abcd', match_count: 2
        }]]);
    });

    it('rejects mismatched v1 content and defers incomplete chunks', async function () {
        for (const [row, verdict] of [
            [legacyHead({ version: 3 }), 'rejected:version'],
            [legacyHead({ txid: 'ef'.repeat(32) }), 'rejected:txid'],
            [legacyHead({ batch_crc32: 'ffffffff' }), 'rejected:batch-crc32'],
            [legacyHead({ match_count: 3 }), 'rejected:match-count'],
            [legacyHead({ total_chunks: 4 }), 'rejected:total-chunks'],
            [legacyHead({ chunks_complete: false }), 'incomplete:chunks']
        ]) {
            expect(await legacy(row).verifyFinalizedArchiveOnChain(
                { batch_seq: 7, txid: TXID }, 'aa')).to.equal(verdict);
        }
    });
}

function registerFoldedArchiveHeadTests(){
    it('accepts only a matching v3 wrapper and content-key archive row', async function () {
        const pub = folded(head());
        const d = { batch_seq: 7, txid: TXID };

        expect(await pub.verifyFinalizedArchiveOnChain(d, 'AA')).to.equal('verified');
        expect(pub.wrapperArgs).to.deep.equal([
            [CP, TXID, { version: 1 }], [CP, TXID, { version: 3 }]
        ]);
        expect(pub.requests[0]).to.not.have.property('author');
    });

    it('defers absent or shallow rows and rejects mismatched folded content', async function () {
        for(const [row, verdict] of [
            [{ exists: false }, 'absent'],
            [head({ confirmations: 5 }), 'shallow'],
            [head({ match_batch_seq: 8 }), 'rejected:batch-seq'],
            [head({ txid: 'ef'.repeat(32) }), 'rejected:txid'],
            [head({ total_chunks: 4 }), 'rejected:total-chunks'],
            [head({ match_count: 3 }), 'rejected:match-count'],
            [head({ status: 'invalid_archive' }), 'rejected:status']
        ]){
            const pub = folded(row);
            expect(await pub.verifyFinalizedArchiveOnChain(
                { batch_seq: 7, txid: TXID }, 'aa')).to.equal(verdict);
        }
    });

    it('rejects v3 when this hub did not co-sign folded content', async function () {
        const pub = Object.assign({}, observed, {
            _observedArchiveCheckpoints: new Map([[7, CP]]),
            _observedFoldArchiveKeys: new Map()
        });
        pub.verifyArchiveIdentityOnChain = async (...args) => {
            pub.wrapperArgs = pub.wrapperArgs || [];
            pub.wrapperArgs.push(args);
            return args[2].version === 1 ? 'absent:other-anchor' : 'verified';
        };

        expect(await pub.verifyFinalizedArchiveOnChain(
            { batch_seq: 7, txid: TXID }, 'aa')).to.equal('rejected:unbound-fold');
        expect(pub.wrapperArgs).to.deep.equal([
            [CP, TXID, { version: 1 }], [CP, TXID, { version: 3 }]
        ]);
    });

    it('accepts a later v1 head even when an omitted fold left a cached content key', async function () {
        const pub = folded(head());
        pub.v1ArchiveContentBindingActive = async () => false;
        pub.verifyArchiveIdentityOnChain = async (...args) => {
            pub.wrapperArgs = [args];
            return args[2].version === 1 ? 'verified' : 'rejected:version';
        };

        expect(await pub.verifyFinalizedArchiveOnChain(
            { batch_seq: 7, txid: TXID }, 'aa')).to.equal('verified');
        expect(pub.wrapperArgs).to.deep.equal([[CP, TXID, { version: 1 }]]);
        expect(pub.requests).to.deep.equal([]);
    });
}

function registerFoldedBatchIdentityTests(){
    it('rejects missing folded batch identities when the announced batch is zero', async function () {
        for(const matchBatchSeq of [null, undefined, '']){
            const pub = folded(head({ match_batch_seq: matchBatchSeq }), 0);
            expect(await pub.verifyFinalizedArchiveOnChain(
                { batch_seq: 0, txid: TXID }, 'aa')).to.equal('rejected:batch-seq');
        }
    });
}

function registerFoldedChunkCoverageTest(){
    it('defers a folded archive head whose chunks are not all indexed', async function () {
        for(const complete of [false, undefined, 'true', 1]){
            const pub = folded(head({ chunks_complete: complete }));
            expect(await pub.verifyFinalizedArchiveOnChain(
                { batch_seq: 7, txid: TXID }, 'aa')).to.equal('incomplete:chunks');
        }
    });
}

function registerDeferredFoldTest(){
    it('uses the same sender-bound check when draining a deferred announcement', async function () {
        const d = { batch_seq: 7, txid: TXID, matches: [] };
        const pub = Object.assign({}, finalizedApply, {
            _deferredFinalized: new Map(), announceRetryTtlMs: 10000, applied: 0
        });
        pub._deferredFinalized.set('fold', {
            d, sender: 'aa', calls: [], rewards: [], quorumRows: quorumRows(), at: Date.now()
        });
        pub.verifyFinalizedArchiveBackfill = async (...args) => {
            pub.verifyArgs = args;
            return 'verified';
        };
        pub.verifyFinalizedAgainstLocal = async () => true;
        pub.applyFinalized = async () => { pub.applied++; };

        await pub.runFinalizedDrain();

        expect(pub.verifyArgs).to.deep.equal([d, 'aa']);
        expect(pub.applied).to.equal(1);
        expect(pub._deferredFinalized.size).to.equal(0);
    });

    it('retains an incomplete archive for another drain pass', async function () {
        const pub = Object.assign({}, finalizedApply, {
            _deferredFinalized: new Map(), announceRetryTtlMs: 10000
        });
        pub._deferredFinalized.set('fold', {
            d: { batch_seq: 7, txid: TXID }, sender: 'aa', calls: [], rewards: [],
            quorumRows: quorumRows(), at: Date.now()
        });
        pub.verifyFinalizedArchiveBackfill = async () => 'incomplete:chunks';

        await pub.runFinalizedDrain();

        expect(pub._deferredFinalized.size).to.equal(1);
    });
}

describe('FINALIZED folded archive content binding', function () {
    registerFoldedArchiveHeadTests();
    registerFoldedBatchIdentityTests();
    registerFoldedChunkCoverageTest();
    registerDeferredFoldTest();
});

describe('FINALIZED legacy archive content binding', function () {
    registerLegacyArchiveHeadTests();
});
