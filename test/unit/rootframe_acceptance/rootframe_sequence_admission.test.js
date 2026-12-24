'use strict';

// Copyright © 2025-2026 Dankest, LLC
// SPDX-License-Identifier: AGPL-3.0-or-later

const zlib = require('node:zlib');
const { expect } = require('chai');
const proxyquire = require('proxyquire').noCallThru();
const rootObserved = require('../../../src/anchor/publisher/archive/root/root_observed.js');
const rootRound = require('../../../src/anchor/publisher/archive/root/root_round.js');
const canonicalForms = require('../../../src/anchor/publisher/canonical_forms.js');
const { archiveRootCommitment } = require('../../../src/anchor/publisher/archive/root/row_root.js');

const body = matchId => ({ network: 'mainnet', matches: [{ match_id: matchId }] });
const ROOT_BODY = body('m1');
const OTHER_BODY = body('m2');
const ROOT = archiveRootCommitment(ROOT_BODY).rowRoot;
const OTHER_ROOT = archiveRootCommitment(OTHER_BODY).rowRoot;
const LEADER = '7c0ed53b32fde969a44e03e6538f95994de32c27ecdb69409a287e5e3026ca36';
const OTHER_LEADER = '561d8500315b6b6d08d43008bd53b63362f7bf8e29d8a84a7cca4d13df1cda82';
const SELF = '61bbd679551e9c61e5a60efb21cb4014b26d4d58f331687c1f436b1604278bb3';
const FOURTH = '4'.repeat(64);
const CP = {
    chain: 'BTC', network: 'mainnet', block_index: 981282,
    checkpoint_seq: 981288, snapshot_block: 981288
};
const NEXT_CP = {
    chain: 'BTC', network: 'mainnet', block_index: 981288,
    checkpoint_seq: 981294, snapshot_block: 981294
};

function methods(){
    return proxyquire('../../../src/anchor/publisher/archive/root/root_sign.js', {
        './row_root.js': {
            publisherRowRootGateReady: async () => true,
            archiveRootCommitment
        },
        '../../canonical_forms.js': { rootArchiveCanonical: () => 'root-canonical' },
        '../../../../validators/identity.js': { verify: () => true }
    });
}

function proposal(batchSeq, author, rowRoot, checkpoint = CP, inline = true){
    const archiveBody = rowRoot === ROOT ? ROOT_BODY : OTHER_BODY;
    const data = {
        network: 'mainnet', snapshot_block: checkpoint.snapshot_block, checkpoint,
        batch_seq: batchSeq, row_count: 1, match_count: 1, row_root: rowRoot,
        sig_pubkey: author, sig: 'leader-signature'
    };
    if(inline) data.archive_b64 = zlib.gzipSync(JSON.stringify(archiveBody)).toString('base64url');
    return { data };
}

function follower({ batches = [], nextSeq = 18, self = SELF } = {}){
    const sent = [];
    const stored = [];
    const fetches = [];
    const ctx = Object.assign({
        network: 'mainnet', dogeConfirmations: 60,
        identity: { getPubkeyHex: () => self, sign: () => 'follower-signature' },
        archiveFollowerPubkeys: async () => [self, LEADER, OTHER_LEADER],
        db: {
            getStateCheckpointByChainAndNetwork: async () => [{}],
            findAnchorRootBatchesBySeq: async (_network, seq) =>
                batches.filter(batch => Number(batch.batch_seq) === Number(seq))
        },
        ownArchiveWrapper: (_local, checkpoint) => ({
            snapshot_block: checkpoint.snapshot_block, network: checkpoint.network
        }),
        verifyArchiveRows: async () => ({ ok: true, refused: [] }),
        getNextBatchSeq: async () => nextSeq,
        recordObservedArchiveLeader: () => {},
        recordObservedArchiveContent: () => {},
        claimArchiveWrapperSlot: async () => true,
        requestRootArchiveSignBody: value => { fetches.push(value); return true; },
        storeSignedRootArchive: async value => stored.push(value),
        noteConsumedBatchSeq: () => {},
        peerManager: { broadcast: (type, value) => sent.push({ type, value }) }
    }, rootObserved, methods());
    ctx._observedArchiveLeadersCap = 32;
    return { ctx, sent, stored, fetches };
}

function signedBatch(author = LEADER, rowRoot = ROOT){
    return {
        id: 1, network: 'mainnet', chain: CP.chain, block_index: CP.block_index,
        checkpoint_seq: CP.checkpoint_seq, row_root: rowRoot, author,
        batch_seq: 18, row_count: 1, match_count: 1, status: 'signed', body_json: '{}'
    };
}

async function failoverSignerSet(fourthSigned){
    const proposed = Object.assign(signedBatch(LEADER), { status: 'proposed' });
    const states = [
        follower({ batches: [proposed], self: LEADER }),
        follower({ batches: [signedBatch()], self: SELF }),
        follower({ batches: fourthSigned ? [signedBatch()] : [], self: FOURTH })
    ];
    for(const state of states)
        await state.ctx.handleRootSignReq(proposal(18, OTHER_LEADER, OTHER_ROOT, NEXT_CP));
    return states.flatMap(state => state.sent
        .filter(message => message.value.sig)
        .map(message => message.value.sig_pubkey)).sort();
}

describe('rootframe sequence admission acceptance', function () {
    it('re-signs an identical reserved proposal and lets the leader complete after timeout', async function () {
        const state = follower({ batches: [signedBatch()], nextSeq: 19 });
        await state.ctx.handleRootSignReq(proposal(18, LEADER, ROOT));

        expect(state.sent).to.have.lengthOf(1);
        expect(state.stored).to.have.lengthOf(1);

        const round = {
            form: 2, batchSeq: 18, rowRoot: ROOT, canonical: 'root-canonical',
            validators: [{ pubkey: SELF }], signatures: new Map(), weighted: false,
            done: false, timer: null, resolve: () => {}
        };
        const leader = Object.assign({
            _foldArchiveRound: round,
            quorumVerified: (_canonical, signatures) => signatures.length === 1
        }, methods(), rootRound, canonicalForms.foldPublisherMethods);
        await leader.handleRootSign({ data: state.sent[0].value });
        expect(round.done).to.equal(true);
        expect(round.signatures).to.deep.equal([{ pubkey: SELF, sig: 'follower-signature' }]);
    });

    it('refuses a different root at the reserved sequence', async function () {
        const state = follower({ batches: [signedBatch()], nextSeq: 19 });
        await state.ctx.handleRootSignReq(proposal(18, LEADER, OTHER_ROOT));
        expect(state.sent.filter(message => message.value.sig)).to.be.empty;
        expect(state.sent, 'same-slot conflicts are ignored without a portable lock claim').to.be.empty;
        expect(state.stored).to.be.empty;
    });

    it('re-signs the reserved root for a failover author', async function () {
        const state = follower({ batches: [signedBatch()], nextSeq: 19 });
        await state.ctx.handleRootSignReq(proposal(18, OTHER_LEADER, ROOT));
        expect(state.sent.filter(message => message.value.sig)).to.have.lengthOf(1);
        expect(state.stored).to.have.lengthOf(1);
    });
});

describe('rootframe checkpoint-slot acceptance', function () {
    it('does not fence a higher proposal on an unsettled lower root', async function () {
        const batches = [];
        const state = follower({ batches, nextSeq: 19 });
        state.ctx.recordObservedRootArchiveKey(18, LEADER, {
            cp: CP, rowRoot: ROOT, rowCount: 1, matchCount: 1
        });

        await state.ctx.handleRootSignReq(proposal(19, OTHER_LEADER, OTHER_ROOT));
        expect(state.sent, 'an unrelated lower slot must not block the current slot').to.have.lengthOf(1);
    });

    it('pins the v1.0.10-equivalent failover signer set in a new checkpoint slot', async function () {
        const expectedSigners = [LEADER, SELF, FOURTH].sort();
        expect(await failoverSignerSet(false), 'signers without the fourth held root')
            .to.deep.equal(expectedSigners);
        expect(await failoverSignerSet(true), 'signers with the fourth held root')
            .to.deep.equal(expectedSigners);
    });

    it('matches the pre-existing late-body behavior across checkpoint slots', async function () {
        // Pre-existing defect: v1.0.10 signs both roots when their checkpoint slots differ.
        const state = follower({ nextSeq: 18 });
        await state.ctx.handleRootSignReq(proposal(18, OTHER_LEADER, OTHER_ROOT, NEXT_CP, false));
        expect(state.fetches).to.have.lengthOf(1);
        await state.ctx.handleRootSignReq(proposal(18, LEADER, ROOT, CP));
        await state.ctx.acceptFetchedRootSignBody(
            { ...state.fetches[0] }, JSON.stringify(OTHER_BODY));
        expect(state.sent.filter(message => message.value.sig)).to.have.lengthOf(2);
    });

    it('matches the pre-existing own-proposal behavior across checkpoint slots', async function () {
        // Pre-existing defect: v1.0.10 lets a former proposer co-sign a new-slot root.
        const proposed = Object.assign(signedBatch(), { status: 'proposed' });
        const state = follower({ batches: [proposed], nextSeq: 18 });
        await state.ctx.handleRootSignReq(proposal(18, OTHER_LEADER, OTHER_ROOT, NEXT_CP));
        expect(state.sent.filter(message => message.value.sig)).to.have.lengthOf(1);
    });
});
