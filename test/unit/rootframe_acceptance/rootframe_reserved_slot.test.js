'use strict';

// Copyright (c) 2025-2026 Dankest, LLC
// SPDX-License-Identifier: AGPL-3.0-or-later

const zlib = require('node:zlib');
const { expect } = require('chai');
const proxyquire = require('proxyquire').noCallThru();
const rootObserved = require('../../../src/anchor/publisher/archive/root/root_observed.js');
const rootStore = require('../../../src/anchor/publisher/archive/root/root_store.js');

const ROOT_A = 'a'.repeat(64);
const ROOT_B = 'b'.repeat(64);
const ROOT_C = 'c'.repeat(64);
const LEADER_A = '1'.repeat(64);
const LEADER_B = '2'.repeat(64);
const SELF = '3'.repeat(64);
const SIGNER = '4'.repeat(64);
const CP_A = {
    chain: 'BTC', network: 'mainnet', block_index: 100,
    checkpoint_seq: 100, snapshot_block: 100
};
const CP_B = {
    chain: 'BTC', network: 'mainnet', block_index: 101,
    checkpoint_seq: 101, snapshot_block: 101
};

function rootSignMethods(){
    return proxyquire('../../../src/anchor/publisher/archive/root/root_sign.js', {
        './row_root.js': {
            publisherRowRootGateReady: async () => true,
            archiveRootCommitment: body => ({
                rowCount: 1, matchCount: 1, rowRoot: String(body.row_root)
            })
        },
        '../../canonical_forms.js': { rootArchiveCanonical: () => 'root-canonical' },
        '../../../../validators/identity.js': { verify: () => true }
    });
}

function proposal(seq, author, root, cp, inline = true){
    const data = {
        network: 'mainnet', snapshot_block: cp.snapshot_block, checkpoint: cp,
        batch_seq: seq, row_count: 1, match_count: 1, row_root: root,
        sig_pubkey: author, sig: 'leader-signature'
    };
    if(inline) data.archive_b64 = zlib.gzipSync(JSON.stringify({
        network: 'mainnet', row_root: root, matches: [{ match_id: 'm1' }]
    })).toString('base64url');
    return { data };
}

function follower(nextSeq = 20){
    const batches = [];
    const sent = [];
    const fetches = [];
    const ctx = Object.assign({
        network: 'mainnet', dogeConfirmations: 60,
        identity: { getPubkeyHex: () => SELF, sign: () => 'follower-signature' },
        archiveFollowerPubkeys: async () => [SELF, LEADER_A, LEADER_B],
        db: {
            getStateCheckpointByChainAndNetwork: async () => [{}],
            findAnchorRootBatchesBySeq: async (_network, seq) =>
                batches.filter(batch => Number(batch.batch_seq) === Number(seq))
        },
        ownArchiveWrapper: (_local, cp) => ({ snapshot_block: cp.snapshot_block, network: cp.network }),
        verifyArchiveRows: async () => ({ ok: true, refused: [] }),
        getNextBatchSeq: async () => nextSeq,
        recordObservedArchiveLeader: () => {},
        recordObservedArchiveContent: () => {},
        claimArchiveWrapperSlot: async () => true,
        requestRootArchiveSignBody: value => { fetches.push(value); return true; },
        storeSignedRootArchive: async value => batches.push({
            network: value.network, batch_seq: value.batchSeq, author: value.author,
            row_root: value.rowRoot, row_count: value.rowCount, match_count: value.matchCount,
            chain: value.cp.chain, block_index: value.cp.block_index,
            checkpoint_seq: value.cp.checkpoint_seq, status: 'signed'
        }),
        noteConsumedBatchSeq: () => {},
        indexerCall: async () => ({ exists: false }),
        peerManager: { broadcast: (type, value) => sent.push({ type, value }) }
    }, rootObserved, rootSignMethods());
    ctx._observedArchiveLeadersCap = 32;
    return { ctx, batches, sent, fetches };
}

function rootRoundMethods(){
    return proxyquire('../../../src/anchor/publisher/archive/root/root_round.js', {
        './row_root.js': {
            archiveRootCommitment: body => ({
                rowCount: 1, matchCount: 1, rowRoot: String(body.row_root)
            }),
            archiveRowTotal: () => 1
        },
        '../quarantine.js': {
            selfVerifiedArchive: async input => ({
                status: null, archive: input.archive, rewardRows: input.rewardRows
            })
        },
        '../../../../validators/identity.js': { verify: () => true }
    });
}

function leaderRoot(root, durable, matchIds = ['m1']){
    const proposed = durable || [];
    const rows = {
        matches: matchIds.map(match_id => ({ match_id, status: 'matched' })), calls: [], rewards: [],
        bridges: [], policies: [], lists: [], checkpoints: [], prices: [], tombstones: []
    };
    return Object.assign({
        network: 'mainnet',
        identity: { getPubkeyHex: () => SELF, sign: () => 'leader-signature' },
        db: {
            findAnchorRootBatchesBySeq: async () => [],
            findReusableAnchorRootBatchBySeq: async (network, seq, author) => proposed.filter(row =>
                row.network === network && Number(row.batch_seq) === Number(seq) &&
                (row.status === 'signed' ||
                    (row.author === author && row.status === 'proposed')))
        },
        orderedBundleSections: group => group,
        cpFromRow: row => row,
        archiveSigningSet: async () => [{ pubkey: SELF, source: 'self', amount: '1' }],
        archiveSigningSetUnresolved: () => false,
        getLiveArchiveIntent: async () => null,
        archiveRoundIntentHeld: () => false,
        getNextBatchSeq: async () => 20,
        reconcileRootBatchSeq: async () => false,
        ownArchiveSeqFloorUnknown: () => false,
        foldSeqSpentByOwnAddress: () => false,
        gatherArchiveRows: async () => rows,
        resolveArchiveRewardSources: async () => [],
        archiveEmptyAfterResolution: () => false,
        buildArchive: async () => ({ json: JSON.stringify({
            v: 1, network: 'mainnet', batch_seq: 20, row_root: root,
            matches: rows.matches, calls: [], rewards: []
        }) }),
        verifyArchiveRows: async () => ({ ok: true, refused: [] }),
        trimTrailingArchiveRows: () => false,
        rootBatchSeqReserved: () => false,
        claimArchiveWrapperSlot: async () => true,
        archiveWire: json => ({ b64: Buffer.from(json).toString('base64url') }),
        storeProposedRootArchive: async value => proposed.push({
            network: value.network, batch_seq: value.batchSeq, row_root: value.rowRoot,
            author: value.author, row_count: value.rowCount, match_count: value.matchCount,
            body_json: value.bodyJson, status: 'proposed'
        })
    }, rootRoundMethods());
}

describe('rootframe reserved slot acceptance', function () {
    it('signs only one root in the same checkpoint slot', async function () {
        const state = follower();
        await state.ctx.handleRootSignReq(proposal(20, LEADER_B, ROOT_B, CP_A, false));
        expect(state.fetches).to.have.lengthOf(1);
        expect(state.sent).to.be.empty;

        await state.ctx.handleRootSignReq(proposal(20, LEADER_A, ROOT_A, CP_A));
        expect(state.sent.filter(message => message.value.sig)).to.have.lengthOf(1);

        await state.ctx.handleRootSignReq(proposal(20, LEADER_B, ROOT_B, CP_A));
        expect(state.sent.filter(message => message.value.sig),
            'admission without a signature must not authorize a replay').to.have.lengthOf(1);
        expect(state.batches.map(batch => batch.row_root)).to.deep.equal([ROOT_A]);
        const refusals = state.sent.filter(message => message.value.signed_root);
        expect(refusals).to.be.empty;
    });

    it('pins cross-checkpoint double-signing as a pre-existing v1.0.10-equivalent defect', async function () {
        // Pin the pre-existing v1.0.10-equivalent defect for a later consensus design.
        const state = follower();
        await state.ctx.handleRootSignReq(proposal(20, LEADER_A, ROOT_A, CP_A));
        await state.ctx.handleRootSignReq(proposal(20, LEADER_B, ROOT_B, CP_B));

        expect(state.sent.filter(message => message.value.sig).map(message =>
            message.value.row_root)).to.deep.equal([ROOT_A, ROOT_B]);
        expect(state.batches.map(batch => batch.row_root)).to.deep.equal([ROOT_A, ROOT_B]);
    });

    it('retries a timed-out leader proposal from its durable row snapshot', async function () {
        const durable = [];
        const first = leaderRoot(ROOT_A, durable);
        const sectionA = await first.collectRootArchive([CP_A], 'mainnet');
        expect(sectionA.rowRoot).to.equal(ROOT_A);

        const retry = leaderRoot(ROOT_B, durable);
        const sectionRetry = await retry.collectRootArchive([CP_B], 'mainnet');
        expect(sectionRetry.rowRoot, 'newly arrived rows must not replace a reserved proposal').to.equal(ROOT_A);
        expect(sectionRetry.bodyJson).to.equal(sectionA.bodyJson);
    });
});

describe('rootframe reserved slot acceptance', function () {
    it('ignores a self-signed failover lock claim', async function () {
        const fetchFrames = [];
        const stored = [];
        const abandoned = [];
        const round = {
            form: 2, batchSeq: 20, rowRoot: ROOT_B, canonical: 'root-canonical',
            cp: CP_B, bundleNetwork: 'mainnet', bundleSnapshotBlock: 101,
            validators: [{ pubkey: SIGNER }], signatures: new Map(), weighted: false,
            done: false, resolve: () => {}, timer: null
        };
        const ctx = Object.assign({}, rootStore, rootSignMethods(), {
            _foldArchiveRound: round,
            network: 'mainnet',
            identity: { getPubkeyHex: () => SELF },
            db: { updateAnchorRootBatchAbandoned: async (...args) => abandoned.push(args) },
            verifyArchiveRows: async () => ({ ok: true, refused: [] }),
            storeProposedRootArchive: async value => stored.push(value),
            finishFoldArchiveRound: value => { value.done = true; },
            peerManager: { broadcast: (type, value) => fetchFrames.push({ type, value }) }
        });

        await ctx.handleRootSign({ data: {
            network: 'mainnet', batch_seq: 20, row_root: ROOT_B,
            sig_pubkey: SIGNER, refusal_sig: 'signed-lock-refusal',
            signed_root: {
                author: LEADER_A, batch_seq: 20, row_root: ROOT_A,
                row_count: 1, match_count: 1, checkpoint: CP_A
            }
        } });
        expect(fetchFrames, 'a refusal must not start body adoption').to.be.empty;
        expect(stored).to.be.empty;
        expect(abandoned).to.be.empty;
        expect(round.done).to.equal(false);
    });
});

describe('rootframe refused-row retry acceptance', function () {
    it('abandons the refused snapshot and retries without its row', async function () {
        const durable = [];
        const first = await leaderRoot(ROOT_A, durable, ['good', 'bad'])
            .collectRootArchive([CP_A], 'mainnet');
        expect(JSON.parse(first.bodyJson).matches.map(row => row.match_id))
            .to.deep.equal(['good', 'bad']);

        const round = { rowRoot: first.rowRoot, cp: CP_A, done: false };
        const refusal = Object.assign({
            db: {
                updateAnchorRootBatchAbandoned: async (_network, rowRoot) => {
                    durable.filter(row => row.row_root === rowRoot)
                        .forEach(row => { row.status = 'abandoned'; });
                }
            },
            finishFoldArchiveRound: value => { value.done = true; }
        }, rootSignMethods());
        await refusal.endRefusedRootRound(round);

        const retry = await leaderRoot(ROOT_C, durable, ['good'])
            .collectRootArchive([CP_B], 'mainnet');
        expect(round.done).to.equal(true);
        expect(retry.rowRoot).to.equal(ROOT_C);
        expect(JSON.parse(retry.bodyJson).matches.map(row => row.match_id))
            .to.deep.equal(['good']);
    });
});

describe('rootframe reserved slot acceptance', function () {
    it('does not fence a current slot on a lower discovery fetch', async function () {
        const state = follower(20);
        state.ctx.recordObservedRootArchiveKey(18, LEADER_A, {
            cp: CP_A, rowRoot: ROOT_A, rowCount: 1, matchCount: 1
        });

        await state.ctx.handleRootSignReq(proposal(20, LEADER_B, ROOT_C, CP_B));
        expect(state.sent.filter(message => message.value.sig)).to.have.lengthOf(1);

        state.batches.push({
            network: 'mainnet', batch_seq: 18, author: LEADER_A, row_root: ROOT_A,
            row_count: 1, match_count: 1, status: 'anchored'
        });
        await state.ctx.handleRootSignReq(proposal(20, LEADER_B, ROOT_C, CP_B));
        expect(state.sent.filter(message => message.value.sig)).to.have.lengthOf(2);
    });
});
