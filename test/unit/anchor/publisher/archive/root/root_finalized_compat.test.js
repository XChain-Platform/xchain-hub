'use strict';

// Copyright (c) 2025-2026 Dankest, LLC
// SPDX-License-Identifier: AGPL-3.0-or-later

const crypto = require('crypto');
const { expect } = require('chai');
const ValidatorIdentity = require('../../../../../../src/validators/identity.js');
const StateAnchorPublisher = require('../../../../../../src/anchor/publisher.js');
const { archiveRootCommitment } = require('../../../../../../src/anchor/publisher/archive/root/row_root.js');
const { archiveRootIndexerStub } = require('../../../../../helpers/archive_root_indexer_stub.js');

const TXID = 'f'.repeat(64);
const ROOT = 'e'.repeat(64);
const CP = {
    chain: 'BTC', network: 'regtest', block_index: 100,
    checkpoint_seq: 4, snapshot_block: 100
};

function identity(label) {
    return new ValidatorIdentity(crypto.createHash('sha256').update(label).digest('hex'));
}

function rootConfirmationRows(publisher, rowRoot, rowCount, matchCount) {
    return [{
        action_index: 10, version: 3, status: 'valid', confirmations: 12,
        checkpoint_chain: CP.chain, checkpoint_network: CP.network,
        block_index: CP.block_index, checkpoint_seq: CP.checkpoint_seq,
        snapshot_block: CP.snapshot_block, publisher,
        row_root: rowRoot, row_count: rowCount, match_count: matchCount,
        match_batch_seq: null, block_index_doge: 900
    }, {
        action_index: 10, version: 3, status: 'valid', confirmations: 12,
        checkpoint_chain: null, checkpoint_network: CP.network,
        block_index: null, checkpoint_seq: null, snapshot_block: CP.snapshot_block,
        publisher, row_root: rowRoot, row_count: rowCount, match_count: matchCount,
        match_batch_seq: 18, block_index_doge: 900
    }];
}

function receiver(leader, rootOnly) {
    const pub = Object.create(StateAnchorPublisher.prototype);
    const settled = [];
    Object.assign(pub, {
        getActiveOraclePublishPubkeys: async () => [leader.getPubkeyHex()],
        isObservedArchiveLeader: () => true,
        noteConsumedBatchSeq: () => {},
        verifyFinalizedAgainstLocal: async () => true,
        finalizedCarriesStrayRows: () => false,
        finalizedNullTxidForged: () => false,
        finalizedRewardsInObservedArchive: (_seq, _sender, rewards) => rewards,
        stageFinalizedBackfill: async data => settled.push(data),
        verifyRootArchiveOnChain: async () => 'verified',
        recordObservedArchiveLeader: () => {},
        observedRootArchiveKey: () => rootOnly ? {
            cp: CP, row_root: ROOT, row_count: 12, match_count: 1
        } : null
    });
    return { pub, settled };
}

function expectRestartedBatchSettled(held, backfills) {
    expect(held).to.include({ status: 'anchored', anchor_txid: TXID, doge_block: 900 });
    expect(backfills).to.have.lengthOf(1);
    expect(backfills[0][0]).to.equal(18);
    expect(backfills[0][1]).to.deep.equal([{ match_id: 'batch-18-row', status: 'finalized' }]);
    expect(backfills[0][2]).to.equal(TXID);
}

describe('row-root FINALIZED rolling compatibility', function () {
    it('a legacy follower rejects the new root-only signature without changing state', function () {
        const leader = identity('root-finalized-leader');
        const sent = [];
        const pub = Object.create(StateAnchorPublisher.prototype);
        Object.assign(pub, {
            identity: leader,
            peerManager: { broadcast: (_type, data) => sent.push(data) }
        });
        pub.announceArchiveFinalized({
            form: 2,
            cp: CP,
            batchSeq: 18, rowRoot: ROOT, rowCount: 12, matchCount: 1
        }, TXID, {
            matchIds: [{ match_id: 'm1', status: 'finalized' }],
            callIds: [], rewardIds: []
        });
        const frame = sent[0];

        expect(frame.matches).to.deep.equal([]);
        expect(ValidatorIdentity.verify(
            pub.finalizedCanonical(18, TXID, frame.matches.length),
            frame.sig, leader.getPubkeyHex())).to.equal(false);
    });

    it('an upgraded follower accepts and settles an old full-list FINALIZED', async function () {
        const leader = identity('old-full-finalized-leader');
        const { pub, settled } = receiver(leader, false);
        const data = {
            batch_seq: 18, txid: TXID,
            matches: [{ match_id: 'm1', status: 'finalized' }],
            calls: [], rewards: [], bridges: [], policies: [], lists: [],
            checkpoints: [], prices: [], tombstones: [],
            sig_pubkey: leader.getPubkeyHex()
        };
        data.sig = leader.sign(pub.finalizedCanonical(18, TXID, 1));

        await pub.handleFinalized({ data });
        expect(settled).to.deep.equal([data]);
    });

    it('an upgraded follower accepts the root-only canonical', async function () {
        const leader = identity('new-root-finalized-leader');
        const { pub, settled } = receiver(leader, true);
        const data = {
            form: 2, network: 'regtest', batch_seq: 18, txid: TXID,
            row_root: ROOT, row_count: 12, match_count: 1,
            checkpoint: CP, snapshot_block: 100,
            matches: [], calls: [], rewards: [], bridges: [], policies: [], lists: [],
            checkpoints: [], prices: [], tombstones: [],
            sig_pubkey: leader.getPubkeyHex()
        };
        data.sig = leader.sign(pub.finalizedRootCanonical(18, TXID, ROOT, 12, 1, CP));

        await pub.handleFinalized({ data });
        expect(settled).to.deep.equal([data]);
    });
});

describe('row-root FINALIZED rolling compatibility', function () {
    it('does not register a member as leader or move numbering before root verification', async function () {
        const leader = identity('unverified-root-finalized-member');
        const moved = [];
        const pub = Object.create(StateAnchorPublisher.prototype);
        Object.assign(pub, {
            _observedArchiveLeaders: new Map(), _observedArchiveCheckpoints: new Map(),
            _observedArchiveLeadersCap: 32,
            getActiveOraclePublishPubkeys: async () => [leader.getPubkeyHex()],
            noteConsumedBatchSeq: seq => moved.push(seq),
            db: { getAnchorRootBatchMetadata: async () => [] },
            verifyRootArchiveOnChain: async () => 'absent',
            stageFinalizedBackfill: async () => { throw new Error('unverified root staged'); }
        });
        const data = {
            form: 2, network: 'regtest', batch_seq: 18, txid: TXID,
            row_root: ROOT, row_count: 12, match_count: 1,
            checkpoint: CP, snapshot_block: 100,
            matches: [], calls: [], rewards: [], bridges: [], policies: [], lists: [],
            checkpoints: [], prices: [], tombstones: [], sig_pubkey: leader.getPubkeyHex()
        };
        data.sig = leader.sign(pub.finalizedRootCanonical(18, TXID, ROOT, 12, 1, CP));

        await pub.handleFinalized({ data });
        expect(pub.isObservedArchiveLeader(18, leader.getPubkeyHex())).to.equal(false);
        expect(pub.observedRootArchiveKey(18, leader.getPubkeyHex())).to.equal(null);
        expect(moved).to.deep.equal([]);
    });
});

describe('row-root FINALIZED rolling compatibility', function () {
    it('verifies and fetches a buried root when this hub never held its body', async function () {
        const leader = identity('missing-root-body-leader');
        const requested = [];
        const rootLookup = archiveRootIndexerStub(() => ({
            exists: true, status: 'valid', txid: TXID, row_root: ROOT,
            row_count: 12, match_count: 1, match_batch_seq: 18,
            confirmations: 12, block_index_doge: 900
        }));
        const pub = Object.create(StateAnchorPublisher.prototype);
        Object.assign(pub, {
            _observedArchiveLeaders: new Map(), _observedArchiveCheckpoints: new Map(),
            _observedArchiveLeadersCap: 32, dogeConfirmations: 2,
            getActiveOraclePublishPubkeys: async () => [leader.getPubkeyHex()],
            noteConsumedBatchSeq: () => {}, verifyFinalizedAgainstLocal: async () => true,
            finalizedCarriesStrayRows: () => false, finalizedNullTxidForged: () => false,
            finalizedRewardsInObservedArchive: (_seq, _sender, rewards) => rewards,
            verifyArchiveIdentityOnChain: async () => 'verified',
            indexers: { DOGE: { url: 'http://indexer' } },
            indexerCall: async (coin, method, params) => method === 'getanchorconfirmations'
                ? { exists: true, truncated: false,
                    anchors: rootConfirmationRows(leader.getPubkeyHex(), ROOT, 12, 1) }
                : rootLookup(coin, method, params),
            db: { getAnchorRootBatch: async () => [] },
            requestRootArchiveRows: action => { requested.push(action); return true; },
            stageFinalizedBackfill: async (data, sender) => {
                expect(await pub.verifyFinalizedArchiveBackfill(data, sender)).to.equal('verified');
                expect(await pub.settleObservedRootArchive(data, sender)).to.equal(true);
            }
        });
        const data = {
            form: 2, network: 'regtest', batch_seq: 18, txid: TXID,
            row_root: ROOT, row_count: 12, match_count: 1,
            checkpoint: CP, snapshot_block: 100,
            matches: [], calls: [], rewards: [], bridges: [], policies: [], lists: [],
            checkpoints: [], prices: [], tombstones: [],
            sig_pubkey: leader.getPubkeyHex()
        };
        data.sig = leader.sign(pub.finalizedRootCanonical(18, TXID, ROOT, 12, 1, CP));

        await pub.handleFinalized({ data });
        expect(requested).to.have.lengthOf(1);
        expect(requested[0]).to.include({
            chain: 'BTC', block_index: 100, checkpoint_seq: 4,
            row_root: ROOT, batch_seq: 18, anchor_txid: TXID
        });
    });
});

describe('row-root FINALIZED rolling compatibility', function () {
    it('does not settle a held root from a formless FINALIZED verified only by its wrapper', async function () {
        const leader = identity('legacy-wrapper-only-root');
        let settled = 0;
        const pub = Object.create(StateAnchorPublisher.prototype);
        Object.assign(pub, {
            dogeConfirmations: 2, indexers: { DOGE: { url: 'http://indexer' } },
            verifyArchiveIdentityOnChain: async () => 'verified',
            observedRootArchiveKey: () => ({
                cp: CP, row_root: ROOT, row_count: 12, match_count: 1
            }),
            indexerCall: archiveRootIndexerStub(() => ({
                exists: true, status: 'valid', txid: TXID, row_root: 'a'.repeat(64),
                row_count: 12, match_count: 1, match_batch_seq: 18,
                confirmations: 12, block_index_doge: 900
            })),
            db: { getAnchorRootBatch: async () => [{ status: 'signed', body_json: '{}' }] },
            settleRootArchiveBody: async () => { settled++; }
        });

        expect(await pub.settleObservedRootArchive({ batch_seq: 18, txid: TXID },
            leader.getPubkeyHex())).to.equal(false);
        expect(settled).to.equal(0);
    });
});

describe('row-root FINALIZED rolling compatibility', function () {
    it('settles a buried signed batch 18 after restart before its rows can be proposed again', async function () {
        const leader = identity('restarted-batch-18-leader');
        const body = { v: 1, network: 'regtest', batch_seq: 18,
            matches: [{ match_id: 'batch-18-row', status: 'finalized' }] };
        const commitment = archiveRootCommitment(body);
        const held = { network: 'regtest', row_root: commitment.rowRoot, author: leader.getPubkeyHex(),
            batch_seq: 18, row_count: commitment.rowCount, match_count: commitment.matchCount,
            body_json: JSON.stringify(body), status: 'signed', anchor_txid: null, doge_block: null };
        const backfills = [];
        const pub = Object.create(StateAnchorPublisher.prototype);
        Object.assign(pub, {
            _observedArchiveLeaders: new Map(), _observedArchiveCheckpoints: new Map(),
            _observedArchiveLeadersCap: 32, dogeConfirmations: 2,
            getActiveOraclePublishPubkeys: async () => [leader.getPubkeyHex()],
            noteConsumedBatchSeq: () => {}, verifyFinalizedAgainstLocal: async () => true,
            finalizedCarriesStrayRows: () => false, finalizedNullTxidForged: () => false,
            finalizedRewardsInObservedArchive: (_seq, _sender, rewards) => rewards,
            verifyArchiveIdentityOnChain: async () => 'verified',
            indexers: { DOGE: { url: 'http://indexer' } },
            indexerCall: async (_coin, method) => method === 'getanchorconfirmations'
                ? { exists: true, truncated: false, anchors: rootConfirmationRows(
                    leader.getPubkeyHex(), commitment.rowRoot,
                    commitment.rowCount, commitment.matchCount) }
                : {
                    exists: true, status: 'valid', txid: TXID, row_root: commitment.rowRoot,
                    row_count: commitment.rowCount, match_count: commitment.matchCount,
                    match_batch_seq: 18, confirmations: 12, block_index_doge: 900
                },
            db: {
                getAnchorRootBatch: async () => [held],
                createAnchorRootBatch: async batch => {
                    Object.assign(held, { status: batch.status, anchor_txid: batch.anchorTxid,
                        doge_block: batch.dogeBlock });
                    return { anchored: true };
                }
            },
            backfillBatch: async (...args) => backfills.push(args),
            broadcastAnchoredRootBatch: async () => {},
            stageFinalizedBackfill: async (data, sender) => {
                const key = pub.observedRootArchiveKey(Number(data.batch_seq), sender);
                expect(await pub.verifyRootArchiveOnChain(data, key)).to.equal('verified');
                await pub.settleObservedRootArchive(data, sender);
            }
        });
        const data = {
            form: 2, network: 'regtest', batch_seq: 18, txid: TXID,
            row_root: commitment.rowRoot, row_count: commitment.rowCount,
            match_count: commitment.matchCount, checkpoint: CP, snapshot_block: 100,
            matches: [], calls: [], rewards: [], bridges: [], policies: [], lists: [],
            checkpoints: [], prices: [], tombstones: [], sig_pubkey: leader.getPubkeyHex()
        };
        data.sig = leader.sign(pub.finalizedRootCanonical(18, TXID, commitment.rowRoot,
            commitment.rowCount, commitment.matchCount, CP));

        expect(pub.observedRootArchiveKey(18, leader.getPubkeyHex())).to.equal(null);
        await pub.handleFinalized({ data });
        expectRestartedBatchSettled(held, backfills);
    });
});
