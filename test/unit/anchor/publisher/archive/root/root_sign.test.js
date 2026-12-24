'use strict';

// Copyright © 2025-2026 Dankest, LLC
// SPDX-License-Identifier: AGPL-3.0-or-later

const zlib = require('zlib');
const { expect } = require('chai');
const proxyquire = require('proxyquire').noCallThru();

const ROOT = 'a'.repeat(64);
const OTHER_ROOT = 'b'.repeat(64);

function rootSignMethods(commitment){
    return proxyquire('../../../../../../src/anchor/publisher/archive/root/root_sign.js', {
        './row_root.js': {
            publisherRowRootGateReady: async () => true,
            archiveRootCommitment: () => commitment
        },
        '../../canonical_forms.js': { rootArchiveCanonical: () => 'root-canonical' },
        '../../../../validators/identity.js': { verify: () => true }
    });
}

function follower(commitment){
    const sent = [];
    const stored = [];
    const observed = [];
    const methods = rootSignMethods(commitment);
    const publisher = Object.assign({
        network: 'regtest',
        identity: { getPubkeyHex: () => '1'.repeat(64), sign: () => 'signed' },
        archiveFollowerPubkeys: async () => ['1'.repeat(64), '2'.repeat(64)],
        db: { getStateCheckpointByChainAndNetwork: async () => [{}] },
        ownArchiveWrapper: () => ({ snapshot_block: 5, network: 'regtest' }),
        verifyArchiveRows: async () => ({ ok: true, refused: [] }),
        getNextBatchSeq: async () => 7,
        recordObservedArchiveLeader: () => observed.push('leader'),
        recordObservedArchiveContent: () => observed.push('content'),
        recordObservedRootArchiveKey: () => observed.push('root'),
        claimArchiveWrapperSlot: async () => true,
        storeSignedRootArchive: async value => stored.push(value),
        peerManager: { broadcast: (type, value) => sent.push({ type, value }) }
    }, methods);
    return { publisher, sent, stored, observed };
}

function request(){
    const body = { matches: [{ match_id: 'm1' }] };
    return {
        data: {
            network: 'regtest', snapshot_block: 5,
            checkpoint: { chain: 'BTC', network: 'regtest', block_index: 5,
                checkpoint_seq: 1, snapshot_block: 5 },
            batch_seq: 7, row_count: 1, match_count: 1, row_root: ROOT,
            archive_b64: zlib.gzipSync(JSON.stringify(body)).toString('base64url'),
            sig_pubkey: '2'.repeat(64), sig: 'leader-signature'
        }
    };
}

describe('StateAnchorPublisher row-root follower signing', function () {
    it('rejects a stale sequence before checkpoint reads or reconciliation', async function () {
        const state = follower({ rowCount: 1, matchCount: 1, rowRoot: ROOT });
        state.publisher.getNextBatchSeq = async () => 8;
        let checkpointReads = 0, reconciles = 0;
        state.publisher.db.getStateCheckpointByChainAndNetwork = async () => { checkpointReads++; return [{}]; };
        state.publisher.reconcileRootBatchSeq = async () => { reconciles++; return false; };
        await state.publisher.handleRootSignReq(request());
        expect(checkpointReads).to.equal(0);
        expect(reconciles).to.equal(0);
    });

    it('refuses a proposal whose recomputed root differs', async function () {
        const state = follower({ rowCount: 1, matchCount: 1, rowRoot: OTHER_ROOT });
        await state.publisher.handleRootSignReq(request());
        expect(state.sent).to.deep.equal([]);
        expect(state.stored).to.deep.equal([]);
        expect(state.observed).to.deep.equal(['leader', 'root']);
    });

    it('stores and signs a locally verified matching body', async function () {
        const state = follower({ rowCount: 1, matchCount: 1, rowRoot: ROOT });
        await state.publisher.handleRootSignReq(request());
        expect(state.stored).to.have.length(1);
        expect(state.stored[0].cp).to.deep.equal(request().data.checkpoint);
        expect(state.observed).to.deep.equal(['leader', 'root', 'content']);
        expect(state.sent).to.have.length(1);
        expect(state.sent[0].value).to.include({ batch_seq: 7, row_root: ROOT, sig: 'signed' });
    });

    it('refuses the legacy signing message once the root gate is ready', async function () {
        const methods = proxyquire('../../../../../../src/anchor/publisher/archive/sign.js', {
            './root/row_root.js': { publisherRowRootGateReady: async () => true }
        });
        let refusal;
        const publisher = Object.assign({}, methods, {
            identity: { getPubkeyHex: () => '1'.repeat(64) },
            noteArchiveSignReqRefusal: reason => { refusal = reason; }
        });
        await publisher.handleSignReq({ data: {
            checkpoint: { network: 'regtest', snapshot_block: 5 },
            sig_pubkey: '2'.repeat(64)
        } });
        expect(refusal).to.equal('legacy_form_after_root_gate');
    });
});
