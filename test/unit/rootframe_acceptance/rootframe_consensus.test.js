'use strict';

// Copyright © 2025-2026 Dankest, LLC
// SPDX-License-Identifier: AGPL-3.0-or-later

const zlib = require('node:zlib');
const { expect } = require('chai');
const proxyquire = require('proxyquire').noCallThru();
const rootObserved = require('../../../src/anchor/publisher/archive/root/root_observed.js');
const archiveObserved = require('../../../src/anchor/publisher/archive/observed.js');
const { archiveRootIndexerStub } = require('../../helpers/archive_root_indexer_stub.js');

const ANCHORED_ROOT = '5ad0afba3d53524a6bfd6f18afae4be6979198c8c14dd6898f1ebd9ba1f32097';
const COMPETING_ROOT = 'b'.repeat(64);
const ANCHOR_TXID = 'a7da4534a5ffac741a41a200f5d866cea3dc6f950007b3a1b457f6b979144212';
const LEADER = '7c0ed53b32fde969a44e03e6538f95994de32c27ecdb69409a287e5e3026ca36';
const FOLLOWER = '561d8500315b6b6d08d43008bd53b63362f7bf8e29d8a84a7cca4d13df1cda82';
const SELF = '61bbd679551e9c61e5a60efb21cb4014b26d4d58f331687c1f436b1604278bb3';
const CHECKPOINT = {
    chain: 'BTC', network: 'mainnet', block_index: 981282,
    checkpoint_seq: 981288, snapshot_block: 981288
};

function withObservedState(ctx) {
    ctx['_observedArchiveLeadersCap'] = 32;
    ctx['_observedArchiveLeaders'] = new Map();
    ctx['_observedArchiveCheckpoints'] = new Map();
    ctx['_observedArchiveContents'] = new Map();
    return ctx;
}

function archiveRootReply(confirmations) {
    return archiveRootIndexerStub(params => ({
        exists: true,
        status: 'valid',
        version: 3,
        txid: ANCHOR_TXID,
        author: 'DStake5yJd2WkDFNuiHviPzsrYe5H9CM7t',
        row_root: params.row_root,
        row_count: params.row_count,
        match_count: params.match_count,
        match_batch_seq: 18,
        confirmations,
        block_index_doge: 6510206
    }));
}

function expectNewSlotSigned(indexerCall, stored, sent) {
    const expectedLookup = {
        chain: 'BTC', network: 'mainnet', block_index: 981282,
        checkpoint_seq: 981288, row_root: ANCHORED_ROOT,
        row_count: 6873, match_count: 0
    };
    expect(indexerCall.calls).to.have.lengthOf(2);
    for(const call of indexerCall.calls) expect(call).to.deep.equal(expectedLookup);
    expect(stored, 'a shallow root from an older checkpoint must not fence a new slot')
        .to.have.lengthOf(1);
    expect(sent.filter(message => message.value.sig),
        'the follower may co-sign the new checkpoint slot').to.have.lengthOf(1);
    expect(sent.filter(message => message.value.signed_root)).to.be.empty;
}

describe('rootframe consensus acceptance', function () {
    it('pins pre-existing v1.0.10-equivalent shallow-root behavior across checkpoint slots', async function () {
        // Pin the pre-existing v1.0.10-equivalent defect for a later consensus design.
        const methods = proxyquire('../../../src/anchor/publisher/archive/root/root_sign.js', {
            './row_root.js': {
                publisherRowRootGateReady: async () => true,
                archiveRootCommitment: () => ({ rowCount: 1, matchCount: 1, rowRoot: COMPETING_ROOT })
            },
            '../../canonical_forms.js': { rootArchiveCanonical: () => 'root-canonical' },
            '../../../../validators/identity.js': { verify: () => true }
        });
        const sent = [];
        const stored = [];
        const heldSigned = {
            id: 1, network: 'mainnet', chain: 'BTC', block_index: 981282,
            checkpoint_seq: 981288, row_root: ANCHORED_ROOT, author: LEADER,
            batch_seq: 18, row_count: 6873, match_count: 0, status: 'signed', body_json: '{}'
        };
        const indexerCall = archiveRootReply(5);
        const ctx = withObservedState(Object.assign({
            network: 'mainnet',
            dogeConfirmations: 60,
            indexers: { DOGE: { url: 'indexer' } },
            indexerCall,
            identity: { getPubkeyHex: () => SELF, sign: () => 'signed' },
            archiveFollowerPubkeys: async () => [SELF, FOLLOWER, LEADER],
            db: {
                getStateCheckpointByChainAndNetwork: async () => [{}],
                findAnchorRootBatchesBySeq: async (network, seq) =>
                    network === 'mainnet' && seq === 18 ? [heldSigned] : []
            },
            ownArchiveWrapper: () => ({ snapshot_block: 981294, network: 'mainnet' }),
            verifyArchiveRows: async () => ({ ok: true, refused: [] }),
            getNextBatchSeq: async () => 18,
            recordObservedArchiveContent: () => {},
            claimArchiveWrapperSlot: async () => true,
            storeSignedRootArchive: async value => stored.push(value),
            noteConsumedBatchSeq: () => {},
            peerManager: { broadcast: (type, value) => sent.push({ type, value }) }
        }, archiveObserved, rootObserved, methods));

        expect(await ctx.reconcileRootBatchSeq('mainnet', 18)).to.equal(false);
        await ctx.handleRootSignReq({ data: {
            network: 'mainnet', snapshot_block: 981294,
            checkpoint: {
                chain: 'BTC', network: 'mainnet', block_index: 981288,
                checkpoint_seq: 981294, snapshot_block: 981294
            },
            batch_seq: 18, row_count: 1, match_count: 1, row_root: COMPETING_ROOT,
            archive_b64: zlib.gzipSync(JSON.stringify({ matches: [{ match_id: 'm1' }] }))
                .toString('base64url'),
            sig_pubkey: FOLLOWER, sig: 'leader-signature'
        } });

        expectNewSlotSigned(indexerCall, stored, sent);
    });
});

describe('rootframe consensus acceptance', function () {
    it('discovers an older missing root even after a later root settled', async function () {
        const requested = [];
        const ctx = withObservedState(Object.assign({
            network: 'mainnet',
            dogeConfirmations: 60,
            indexers: { DOGE: { url: 'indexer' } },
            ownArchiveSeqFloor: () => 15,
            noteConsumedBatchSeq: () => {},
            requestRootArchiveRows: async request => { requested.push(request); return true; },
            indexerCall: async (coin, method) => {
                expect(coin).to.equal('DOGE');
                if(method === 'getanchoraction')
                    return { exists: true, status: 'valid', version: 3, txid: ANCHOR_TXID };
                return {
                    exists: true,
                    truncated: false,
                    next_after_action_index: null,
                    anchors: [
                        {
                            action_index: 53433, section_index: 0, status: 'valid', version: 3,
                            checkpoint_chain: 'BTC', checkpoint_network: 'mainnet',
                            block_index: 981282, checkpoint_seq: 981288, snapshot_block: 981288,
                            publisher: LEADER, match_batch_seq: null, match_count: 0,
                            row_count: 6873, row_root: ANCHORED_ROOT,
                            block_index_doge: 6510206, confirmations: 190
                        },
                        {
                            action_index: 53433, section_index: 3, status: 'valid', version: 3,
                            checkpoint_chain: null, checkpoint_network: 'mainnet',
                            block_index: null, checkpoint_seq: null, snapshot_block: 981288,
                            publisher: LEADER, match_batch_seq: 18, match_count: 0,
                            row_count: 6873, row_root: ANCHORED_ROOT,
                            block_index_doge: 6510206, confirmations: 190
                        }
                    ]
                };
            },
            db: {
                findAnchorRootSettledSeqs: async () => [{ author: FOLLOWER, batch_seq: 19 }],
                getAnchorRootBatch: async () => [],
                findAnchorRootDiscoveryCheckpoints: async (network, beforeId) => {
                    expect(network).to.equal('mainnet');
                    return beforeId > 53433
                        ? [{ id: 53433, ...CHECKPOINT, anchor_txid: null }] : [];
                }
            }
        }, archiveObserved, rootObserved));

        for(let pass = 0; pass < 6 && requested.length === 0; pass++)
            await ctx.runRootArchiveDiscovery();

        expect(requested.map(request => request.batch_seq),
            'a global settled high-water mark must not hide an older root').to.deep.equal([18]);
    });
});
