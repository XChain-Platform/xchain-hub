'use strict';

// Copyright © 2025-2026 Dankest, LLC
// SPDX-License-Identifier: AGPL-3.0-or-later

const { expect } = require('chai');
const sinon = require('sinon');
const rootObserved = require('../../../src/anchor/publisher/archive/root/root_observed.js');

const AUTHOR = '7c0ed53b32fde969a44e03e6538f95994de32c27ecdb69409a287e5e3026ca36';
const ROOT_18 = '5ad0afba3d53524a6bfd6f18afae4be6979198c8c14dd6898f1ebd9ba1f32097';
const ROOT_19 = '9'.repeat(64);
const TX_18 = 'a'.repeat(64);
const TX_19 = 'b'.repeat(64);

function checkpoint(id, seq, txid) {
    return {
        id, chain: 'BTC', network: 'mainnet', block_index: 981200 + seq,
        checkpoint_seq: 981206 + seq, snapshot_block: 981206 + seq,
        anchor_txid: txid
    };
}

function confirmations(seq) {
    const root = seq === 18 ? ROOT_18 : ROOT_19;
    const action = 53000 + seq;
    const common = {
        action_index: action, status: 'valid', version: 3,
        checkpoint_network: 'mainnet', snapshot_block: 981206 + seq,
        publisher: AUTHOR, row_count: 10, match_count: 0, row_root: root,
        block_index_doge: 6510206, confirmations: 190
    };
    return {
        exists: true, truncated: false, anchors: [
            Object.assign({}, common, {
                section_index: 0, checkpoint_chain: 'BTC', block_index: 981200 + seq,
                checkpoint_seq: 981206 + seq, match_batch_seq: null
            }),
            Object.assign({}, common, {
                section_index: 3, checkpoint_chain: null, block_index: null,
                checkpoint_seq: null, match_batch_seq: seq
            })
        ]
    };
}

function discoveryContext(options = {}) {
    const candidates = options.candidates || [checkpoint(18, 18, TX_18)];
    const requested = [];
    const keys = new Map();
    const stored = new Set();
    const ctx = Object.assign({
        network: 'mainnet', dogeConfirmations: 60, announceRetryMs: 1000,
        indexers: { DOGE: { url: 'indexer' } },
        ownArchiveSeqFloor: options.ownArchiveSeqFloor || (() => 15),
        indexerCall: async (_coin, method, params) => {
            expect(method).to.equal('getanchorconfirmations');
            return confirmations(params.txid === TX_18 ? 18 : 19);
        },
        db: {
            getNextAnchorBatchSeq: async () => [{ next_seq: options.nextSeq || 16 }],
            getAnchorRootBatch: async (_network, rowRoot) =>
                stored.has(rowRoot) ? [{ status: 'anchored' }] : [],
            findAnchorRootDiscoveryCheckpoints: async (_network, beforeId, limit) =>
                candidates.filter(row => row.id < beforeId).sort((a, b) => b.id - a.id).slice(0, limit)
        },
        recordObservedRootArchiveKey(seq, author, signed) {
            keys.set(seq + '|' + author, {
                row_root: signed.rowRoot, row_count: signed.rowCount, match_count: signed.matchCount
            });
        },
        observedRootArchiveKey(seq, author) { return keys.get(seq + '|' + author); },
        recordObservedArchiveLeader() {},
        noteConsumedBatchSeq() {},
        requestRootArchiveRows: async request => {
            requested.push(request.batch_seq);
            const accepted = options.fetch ? await options.fetch(request, requested.length) : true;
            if(accepted) stored.add(request.row_root);
            return true;
        }
    }, rootObserved);
    return { ctx, requested };
}

describe('rootframe discovery acceptance', function () {
    it('retries a failed sequence after this hub publishes a later sequence', async function () {
        const clock = sinon.useFakeTimers();
        try {
            let ownFloor = 17;
            const { ctx, requested } = discoveryContext({
                ownArchiveSeqFloor: () => ownFloor,
                fetch: async (_request, attempt) => attempt > 1
            });

            expect(await ctx.runRootArchiveDiscovery()).to.equal(0);
            ownFloor = 20;
            await clock.tickAsync(1000);
            expect(await ctx.runRootArchiveDiscovery()).to.equal(0);
            expect(await ctx.runRootArchiveDiscovery()).to.equal(1);
            expect(requested).to.deep.equal([18, 18]);
        } finally {
            clock.restore();
        }
    });

    it('does not use stamped rows as the floor when boot seeding failed', async function () {
        const { ctx, requested } = discoveryContext({
            ownArchiveSeqFloor: () => -1,
            nextSeq: 20
        });
        ctx._ownArchiveSeqFloorKnown = false;

        expect(await ctx.runRootArchiveDiscovery()).to.equal(0);
        expect(await ctx.runRootArchiveDiscovery()).to.equal(1);
        expect(requested).to.deep.equal([18]);
    });
});

describe('rootframe discovery acceptance', function () {
    it('retries the same checkpoint candidate after an indexer error', async function () {
        const batch = {
            id: 1, network: 'mainnet', row_root: ROOT_18, author: AUTHOR,
            batch_seq: 18, row_count: 10, match_count: 0, status: 'signed', body_json: '{}'
        };
        const offsets = [];
        let calls = 0;
        const ctx = Object.assign({
            network: 'mainnet', dogeConfirmations: 60,
            indexers: { DOGE: { url: 'indexer' } },
            db: {
                findSignedAnchorRootBatches: async () => [batch],
                findAnchorRootCheckpointCandidates: async (_network, _createdAt, offset) => {
                    offsets.push(offset);
                    return [checkpoint(1, offset === 0 ? 18 : 19, null)];
                }
            },
            indexerCall: async (_coin, _method, params) => {
                calls++;
                if(calls === 1) throw new Error('temporary indexer failure');
                if(params.block_index !== 981218) return { exists: false };
                return {
                    exists: true, status: 'valid', txid: TX_18, row_root: ROOT_18,
                    row_count: 10, match_count: 0, match_batch_seq: 18,
                    confirmations: 190, block_index_doge: 6510206
                };
            },
            settleRootArchiveBody: async () => {},
            noteConsumedBatchSeq() {}
        }, rootObserved);

        expect(await ctx.runSignedRootReconciliation()).to.equal(0);
        ctx._signedRootRetry.clear();
        expect(await ctx.runSignedRootReconciliation()).to.equal(1);
        expect(offsets).to.deep.equal([0, 0]);
    });

    it('settles sequence 18 before an already visible sequence 19', async function () {
        const { ctx, requested } = discoveryContext({
            candidates: [checkpoint(19, 19, TX_19), checkpoint(18, 18, TX_18)]
        });

        for(let pass = 0; pass < 6 && requested.length < 2; pass++)
            await ctx.runRootArchiveDiscovery();
        expect(requested).to.deep.equal([18, 19]);
    });
});
