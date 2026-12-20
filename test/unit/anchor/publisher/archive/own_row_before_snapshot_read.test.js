'use strict';

// Copyright © 2025-2026 Dankest, LLC
// SPDX-License-Identifier: AGPL-3.0-or-later

// Pins the archive follower's snapshot-set read behind its own checkpoint row: a sign
// request that names a checkpoint this hub does not hold, or holds at another
// snapshot_block, never reaches the capability snapshot read at the peer's height.

const zlib = require('zlib');
const { expect } = require('chai');
const proxyquire = require('proxyquire').noCallThru();
const archiveSignMethods = require('../../../../../src/anchor/publisher/archive/sign.js');
const archiveRowMethods = require('../../../../../src/anchor/publisher/archive/rows.js');

const ROOT = 'a'.repeat(64);
const MY_PUBKEY = '1'.repeat(64);
const SENDER = '2'.repeat(64);
const HELD_SNAPSHOT = 900;
const HOSTILE_SNAPSHOT = 987654321;
const ELECTION_BLOCK = 1000;

function heldRow(){
    return {
        chain: 'BTC', network: 'regtest', block_index: 950,
        block_hash: 'b'.repeat(64), ledger_hash: 'c'.repeat(64),
        actions_hash: 'd'.repeat(64), contract_hash: 'e'.repeat(64),
        checkpoint_seq: 3, snapshot_block: HELD_SNAPSHOT
    };
}

function wireCheckpoint(overrides){
    return Object.assign(heldRow(), overrides || {});
}

// The real own-row guard over a db stub, with every capability read counted by height.
function ownRowParts(rows){
    const reads = [];
    return {
        reads,
        parts: {
            identity: { getPubkeyHex: () => MY_PUBKEY, sign: () => 'signed' },
            network: 'regtest',
            db: { getStateCheckpointByChainAndNetwork: async () => rows },
            cpFromRow: archiveRowMethods.cpFromRow,
            ownArchiveWrapper: archiveSignMethods.ownArchiveWrapper,
            archiveFollowerPubkeys: async (block) => {
                reads.push(Number(block));
                return [MY_PUBKEY, SENDER];
            },
            getNextBatchSeq: async () => 7
        }
    };
}

function rootFollower(rows){
    const methods = proxyquire('../../../../../src/anchor/publisher/archive/root/root_sign.js', {
        './row_root.js': {
            publisherRowRootGateReady: async () => true,
            archiveRootCommitment: () => ({ rowCount: 1, matchCount: 1, rowRoot: ROOT })
        },
        '../../canonical_forms.js': { rootArchiveCanonical: () => 'root-canonical' },
        '../../../../validators/identity.js': { verify: () => true }
    });
    const { reads, parts } = ownRowParts(rows);
    const sent = [];
    const observed = [];
    const publisher = Object.assign({}, methods, parts, {
        verifyArchiveRows: async () => ({ ok: true, refused: [] }),
        recordObservedArchiveLeader: () => observed.push('leader'),
        recordObservedRootArchiveKey: () => observed.push('root'),
        recordObservedArchiveContent: () => observed.push('content'),
        claimArchiveWrapperSlot: async () => true,
        storeSignedRootArchive: async () => observed.push('stored'),
        peerManager: { broadcast: (type, value) => sent.push(value) }
    });
    return { publisher, reads, sent, observed };
}

function rootRequest(cp){
    return { data: {
        network: 'regtest', snapshot_block: cp.snapshot_block, checkpoint: cp,
        batch_seq: 7, row_count: 1, match_count: 1, row_root: ROOT,
        archive_b64: zlib.gzipSync(JSON.stringify({ matches: [{ match_id: 'm1' }] })).toString('base64url'),
        sig_pubkey: SENDER, sig: 'leader-signature'
    }};
}

function legacyFollower(rows){
    const { reads, parts } = ownRowParts(rows);
    const refusals = [];
    const signed = [];
    const publisher = Object.assign(Object.create(archiveSignMethods), parts, {
        hub: { resolveBtcLatestBlock: async () => ELECTION_BLOCK },
        electionToleranceBlocks: 5,
        noteArchiveSignReqRefusal: reason => refusals.push(reason),
        verifiedArchiveCanonical: () => 'canonical',
        decodeArchiveProposal: () => ({ matches: [{}] }),
        archiveSenderUnlocked: () => true,
        bindObservedArchiveLeader: () => {},
        verifyArchiveRows: async () => ({ ok: true, refused: [] }),
        coSignArchive: async () => signed.push('signed')
    });
    return { publisher, reads, refusals, signed };
}

function legacyRequest(cp){
    return { data: {
        checkpoint: cp, election_block: ELECTION_BLOCK, batch_seq: 7,
        sig_pubkey: SENDER, sig: 'leader-signature'
    }};
}

describe('Archive follower own row gates the snapshot-set read', function () {
    describe('row-root sign request', function () {
        it('makes no snapshot read for a checkpoint this hub does not hold', async function () {
            const state = rootFollower([]);
            await state.publisher.handleRootSignReq(rootRequest(
                wireCheckpoint({ snapshot_block: HOSTILE_SNAPSHOT })));
            expect(state.reads).to.deep.equal([]);
            expect(state.sent).to.deep.equal([]);
            expect(state.observed).to.deep.equal([]);
        });

        it('makes no snapshot read when a held checkpoint is named at another height', async function () {
            const state = rootFollower([heldRow()]);
            await state.publisher.handleRootSignReq(rootRequest(
                wireCheckpoint({ snapshot_block: HOSTILE_SNAPSHOT })));
            expect(state.reads).to.deep.equal([]);
            expect(state.sent).to.deep.equal([]);
            expect(state.observed).to.deep.equal([]);
        });

        it('reads the set once at the held height and signs an honest request', async function () {
            const state = rootFollower([heldRow()]);
            await state.publisher.handleRootSignReq(rootRequest(wireCheckpoint()));
            expect(state.reads).to.deep.equal([HELD_SNAPSHOT]);
            expect(state.observed).to.deep.equal(['leader', 'root', 'content', 'stored']);
            expect(state.sent).to.have.length(1);
            expect(state.sent[0]).to.include({ batch_seq: 7, row_root: ROOT, sig: 'signed' });
        });
    });

    describe('v1 sign request', function () {
        it('reads only the election set for a checkpoint this hub does not hold', async function () {
            const state = legacyFollower([]);
            await state.publisher.handleSignReq(legacyRequest(
                wireCheckpoint({ snapshot_block: HOSTILE_SNAPSHOT })));
            expect(state.reads).to.deep.equal([ELECTION_BLOCK]);
            expect(state.refusals).to.deep.equal(['local_checkpoint_mismatch']);
            expect(state.signed).to.deep.equal([]);
        });

        it('reads only the election set when a held checkpoint is named at another height', async function () {
            const state = legacyFollower([heldRow()]);
            await state.publisher.handleSignReq(legacyRequest(
                wireCheckpoint({ snapshot_block: HOSTILE_SNAPSHOT })));
            expect(state.reads).to.deep.equal([ELECTION_BLOCK]);
            expect(state.refusals).to.deep.equal(['local_checkpoint_mismatch']);
            expect(state.signed).to.deep.equal([]);
        });

        it('reads the snapshot set at the held height and co-signs an honest request', async function () {
            const state = legacyFollower([heldRow()]);
            await state.publisher.handleSignReq(legacyRequest(wireCheckpoint()));
            expect(state.reads).to.deep.equal([ELECTION_BLOCK, HELD_SNAPSHOT]);
            expect(state.refusals).to.deep.equal([]);
            expect(state.signed).to.deep.equal(['signed']);
        });
    });
});
