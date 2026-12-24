'use strict';

const { expect } = require('chai');
const sinon = require('sinon');
const rootObserved = require('../../../src/anchor/publisher/archive/root/root_observed.js');
const rootStore = require('../../../src/anchor/publisher/archive/root/root_store.js');

const AUTHOR = '7c0ed53b32fde969a44e03e6538f95994de32c27ecdb69409a287e5e3026ca36';
const ROW_ROOT = '5ad0afba3d53524a6bfd6f18afae4be6979198c8c14dd6898f1ebd9ba1f32097';
const TXID = 'a'.repeat(64);

function confirmations() {
    const common = {
        action_index: 53018, status: 'valid', version: 3,
        checkpoint_network: 'mainnet', snapshot_block: 981288,
        publisher: AUTHOR, row_count: 10, match_count: 0, row_root: ROW_ROOT,
        block_index_doge: 6510206, confirmations: 190
    };
    return {
        exists: true, truncated: false, anchors: [
            Object.assign({}, common, {
                section_index: 0, checkpoint_chain: 'BTC', block_index: 981282,
                checkpoint_seq: 981288, match_batch_seq: null
            }),
            Object.assign({}, common, {
                section_index: 3, checkpoint_chain: null, block_index: null,
                checkpoint_seq: null, match_batch_seq: 18
            })
        ]
    };
}

function context() {
    const sent = [];
    const keys = new Map();
    const peerManager = {
        peers: new Map([
            ['peer-a-socket', { state: 'open', validatorAddr: 'peer-a', signing_pubkey: AUTHOR }],
            ['peer-b-socket', { state: 'open', validatorAddr: 'peer-b', signing_pubkey: 'b'.repeat(64) }]
        ]),
        peerSupportsAnchorRootProtocol: () => true,
        sendToPeer(addr, type, data) { sent.push({ addr, type, data }); return true; }
    };
    const ctx = Object.assign({
        network: 'mainnet', dogeConfirmations: 60, announceRetryMs: 1000,
        anchorRootResponderTimeoutMs: 100,
        indexers: { DOGE: { url: 'indexer' } }, peerManager,
        db: {
            getAnchorRootBatch: async () => [],
            findAnchorRootDiscoveryCheckpoints: async (_network, beforeId) => beforeId > 18 ? [{
                id: 18, chain: 'BTC', network: 'mainnet', block_index: 981282,
                checkpoint_seq: 981288, snapshot_block: 981288, anchor_txid: TXID
            }] : []
        },
        indexerCall: async (_coin, method) => {
            expect(method).to.equal('getanchorconfirmations');
            return confirmations();
        },
        recordObservedRootArchiveKey(seq, author, signed) {
            keys.set(seq + '|' + author, {
                row_root: signed.rowRoot, row_count: signed.rowCount, match_count: signed.matchCount
            });
        },
        observedRootArchiveKey(seq, author) { return keys.get(seq + '|' + author); },
        recordObservedArchiveLeader() {},
        noteConsumedBatchSeq() {}
    }, rootStore, rootObserved);
    return { ctx, sent };
}

describe('rootframe discovery timeout retry acceptance', function () {
    it('keeps a sent root unsettled and retries it after every responder times out', async function () {
        const clock = sinon.useFakeTimers();
        try {
            const { ctx, sent } = context();

            expect(await ctx.runRootArchiveDiscovery()).to.equal(0);
            expect(sent.map(request => request.addr)).to.deep.equal(['peer-a-socket']);
            expect(ctx._rootDiscoveryWork).to.have.lengthOf(1);
            expect(ctx._rootDiscoverySettled.size).to.equal(0);

            await clock.tickAsync(101);
            expect(sent.map(request => request.addr)).to.deep.equal([
                'peer-a-socket', 'peer-b-socket'
            ]);
            await clock.tickAsync(101);
            expect(ctx.anchorRootRowRequests.size).to.equal(0);

            await clock.tickAsync(798);
            expect(await ctx.runRootArchiveDiscovery()).to.equal(0);
            expect(sent.map(request => request.addr)).to.deep.equal([
                'peer-a-socket', 'peer-b-socket', 'peer-a-socket'
            ]);
            expect(ctx._rootDiscoveryWork).to.have.lengthOf(1);
            expect(ctx._rootDiscoverySettled.size).to.equal(0);
        } finally {
            clock.restore();
        }
    });
});
