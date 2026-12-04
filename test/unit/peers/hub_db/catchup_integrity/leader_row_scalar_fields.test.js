'use strict';

// Copyright © 2025-2026 Dankest, LLC
// SPDX-License-Identifier: AGPL-3.0-or-later

const { expect } = require('chai');
const sinon = require('sinon');
const ValidatorIdentity = require('../../../../../src/validators/identity.js');
const swq = require('../../../../../src/consensus/stake_weighted_quorum.js');
const ar = require('../../../../../src/consensus/gates/anchor_reward_gate.js');
const admissionHeight = require('../../../../../src/lib/admission_height.js');
const remoteTokens = require('../../../../../src/cross_chain/remote_token_snapshots.js');
const checkpointForms = require('../../../../../src/anchor/checkpoint_engine/canonical_forms.js');
const checkpointMethods = require('../../../../../src/anchor/checkpoint_engine/sign.js');
const attestMethods = require('../../../../../src/anchor/publisher/attest_round.js');
const AttestationResponseMirror = require('../../../../../src/attestation/response_mirror.js');
const { MIRROR_COLUMNS } = require('../../../../../src/attestation/response_mirror/constants.js');
const capabilityVerifier = require('../../../../../src/oracle/price_aggregator/capability_catchup_verifier.js');
const checkpointVerifier = require('../../../../../src/anchor/checkpoint_engine/catchup_verifier.js');
const rewardVerifier = require('../../../../../src/anchor/publisher/reward_catchup_verifier.js');
const registry = require('../../../../../src/peers/hub_db/catchup_verifiers.js');
const { storeVerifiedRow } = require('../../../../../src/peers/hub_db/catchup_rows.js');

const PUBKEY = 'ab'.repeat(32);

function identities(count) {
    return Array.from({ length: count }, () => {
        const pair = ValidatorIdentity.generate();
        return new ValidatorIdentity(pair.privkeyHex);
    });
}

function accepted(verdict) {
    return verdict === true || Boolean(verdict && verdict.ok === true);
}

async function verifyAndStore(verifier, table, row, context, db) {
    const verdict = await verifier(row, context);
    if (accepted(verdict)) await storeVerifiedRow(db, table, verdict.row || row);
    return verdict;
}

function remoteTokenRow(signers) {
    const offer = { give_tick: 'REMOTE', give_decimals: 8,
        give_owner: 'owner-address', action_index: 7 };
    const row = Object.assign(
        remoteTokens.buildRemoteTokenSnapshot('mainnet', 1, 'doge', offer),
        admissionHeight.admitBlocksToColumns({ BTC: 5, DOGE: 5, LTC: 5 }),
        { finalizing_view: 3, status: 'finalized', btc_chain_id: '11'.repeat(32) }
    );
    const canonical = remoteTokens.canonicalRemoteTokenSnapshot(row, row.finalizing_view);
    row.validator_signatures = JSON.stringify(signers.slice(0, 3).map(signer => ({
        pubkey: signer.getPubkeyHex(), sig: signer.sign(canonical)
    })));
    return row;
}

function remoteTokenContext(signers) {
    return { resolveCapabilityValidators: async () => signers.map(signer => ({
        pubkey: signer.getPubkeyHex(), source: '', amount: '1'
    })) };
}

function capabilityContext() {
    const snapshot = { validators: [{ pubkey: PUBKEY, source: 'stake-source', weight: '125.50' }] };
    return { hub: { network: 'testnet', capabilitySnapshot: {
        getWeightSnapshot: async () => snapshot
    } } };
}

function responseFixture() {
    const requestId = 'cd'.repeat(32);
    const body = 'response body';
    const row = {
        network: 'mainnet', request_id: requestId,
        request_action_index: 42, request_block_index: 800000,
        provider_id: 'provider', status: 'ok', response_payload: body,
        response_hash: 'ef'.repeat(32), meta: '', effective_time: 100,
        admit_block_btc: 800010, signer_pubkeys: JSON.stringify([PUBKEY]),
        signatures: JSON.stringify([{ pubkey: PUBKEY, sig: '12'.repeat(64) }]),
        widen: 0, batch_action_index: 7, finalized_at: 100
    };
    const mirror = new AttestationResponseMirror({ network: 'mainnet' });
    sinon.stub(mirror, 'resolveLocalRequest').resolves({
        request: { request_id: requestId, block_index: 800000, action_index: 42 },
        latestBlock: 800010
    });
    sinon.stub(mirror, 'isMirrorEra').returns(true);
    sinon.stub(mirror, 'verifyGossipedRow').resolves({ ok: true, error: null });
    return { row, context: { hub: { attestationResponseMirror: mirror } } };
}

function rewardRow(signers) {
    const publisher = signers[0].getPubkeyHex();
    const row = {
        chain: 'DOGE', network: 'mainnet', reward_type: 'anchor_bundle',
        round_reference: 100, snapshot_block: 100, publisher,
        reward_amount: ar.ANCHOR_REWARD_AMOUNT, doge_anchor_txid: '34'.repeat(32)
    };
    const canonical = attestMethods.attestationCanonical(row, publisher);
    row.publisher_attestations = JSON.stringify(signers.slice(0, 3).map(signer => ({
        pubkey: signer.getPubkeyHex(), sig: signer.sign(canonical)
    })));
    return row;
}

function rewardContext(signers) {
    return { resolveCapabilitySet: async () => signers.map(signer => ({
        pubkey: signer.getPubkeyHex(), source: '', amount: '1'
    })) };
}

function checkpointRow(signers) {
    const row = {
        chain: 'BTC', network: 'mainnet', block_index: 91,
        block_hash: 'ab'.repeat(32), ledger_hash: 'cd'.repeat(32),
        actions_hash: 'ef'.repeat(32), contract_hash: 'fa'.repeat(32),
        checkpoint_seq: 1000000, snapshot_block: 1000000,
        state_root: 'bc'.repeat(32), state_root_version: 1,
        block_merkle_root: 'de'.repeat(32), block_merkle_version: 1
    };
    const canonical = checkpointForms.canonicalCheckpoint(row);
    row.validator_signatures = JSON.stringify(signers.slice(0, 3).map(signer => ({
        pubkey: signer.getPubkeyHex(), sig: signer.sign(canonical)
    })));
    return row;
}

describe('peer catch-up leader row scalar fields', function () {
    afterEach(function () { sinon.restore(); });

    it('refuses object-valued remote-token store columns', async function () {
        const signers = identities(4);
        const verify = registry.getCatchupVerifier('remote_token_snapshots');
        const fields = ['admit_block_btc', 'admit_block_ltc', 'admit_block_doge',
            'finalizing_view', 'validator_signatures', 'status', 'btc_chain_id'];
        const acceptedFields = [], writtenFields = [];
        for (const field of fields) {
            const row = remoteTokenRow(signers);
            row[field] = field === 'validator_signatures'
                ? JSON.parse(row[field]) : [row[field]];
            const write = sinon.stub().resolves({ affectedRows: 1 });
            const verdict = await verifyAndStore(verify, 'remote_token_snapshots', row,
                remoteTokenContext(signers), { insertRemoteTokenSnapshot: write });
            if (accepted(verdict)) acceptedFields.push(field);
            if (write.called) writtenFields.push(field);
        }
        expect({ acceptedFields, writtenFields }).to.deep.equal({ acceptedFields: [], writtenFields: [] });
    });

    it('refuses object-valued capability snapshot store columns', async function () {
        sinon.stub(swq, 'isStakeWeightedQuorumActive').returns(true);
        const base = {
            snapshot_block: 900000, capability: 'attestation', signing_pubkey: PUBKEY,
            source: 'stake-source', amount: '125.50', btc_chain_id: '56'.repeat(32)
        };
        const acceptedFields = [], writtenFields = [];
        for (const field of Object.keys(base)) {
            const row = Object.assign({}, base, { [field]: [base[field]] });
            const write = sinon.stub().resolves({ affectedRows: 1 });
            const verdict = await verifyAndStore(capabilityVerifier.verifyCapabilitySnapshotRow,
                'capability_snapshots', row, capabilityContext(), { createCapabilitySnapshots: write });
            if (accepted(verdict)) acceptedFields.push(field);
            if (write.called) writtenFields.push(field);
        }
        expect({ acceptedFields, writtenFields }).to.deep.equal({ acceptedFields: [], writtenFields: [] });
    });
});

describe('remaining peer catch-up leader row stores', function () {
    afterEach(function () { sinon.restore(); });

    it('refuses object-valued attestation response store columns', async function () {
        const verify = require('../../../../../src/attestation/response_mirror/catchup_verifier.js')
            .verifyAttestationResponseRow;
        const acceptedFields = [], writtenFields = [];
        for (const field of MIRROR_COLUMNS) {
            const fixture = responseFixture();
            fixture.row[field] = [fixture.row[field]];
            const write = sinon.stub().resolves({ affectedRows: 1 });
            const verdict = await verifyAndStore(verify, 'attestation_responses', fixture.row,
                fixture.context, { createAttestationResponseMirrorRow: write });
            if (accepted(verdict)) acceptedFields.push(field);
            if (write.called) writtenFields.push(field);
            sinon.restore();
        }
        expect({ acceptedFields, writtenFields }).to.deep.equal({ acceptedFields: [], writtenFields: [] });
    });
});

describe('anchor peer catch-up leader row stores', function () {
    afterEach(function () { sinon.restore(); });

    it('refuses object-valued anchor reward store columns', async function () {
        const signers = identities(4);
        const fields = ['chain', 'network', 'reward_type', 'round_reference', 'snapshot_block',
            'publisher', 'reward_amount', 'publisher_attestations', 'doge_anchor_txid'];
        const acceptedFields = [], writtenFields = [];
        for (const field of fields) {
            const row = rewardRow(signers);
            row[field] = field === 'publisher_attestations'
                ? JSON.parse(row[field]) : [row[field]];
            const write = sinon.stub().resolves({ affectedRows: 1 });
            const verdict = await verifyAndStore(rewardVerifier.verifyAnchorRewardCatchupRow,
                'anchor_reward_attestations', row, rewardContext(signers),
                { createAnchorRewardAttestation: write });
            if (accepted(verdict)) acceptedFields.push(field);
            if (write.called) writtenFields.push(field);
        }
        expect({ acceptedFields, writtenFields }).to.deep.equal({ acceptedFields: [], writtenFields: [] });
    });

    it('stores state checkpoints only from the verifier canonical row', async function () {
        const signers = identities(4);
        const scalar = checkpointRow(signers);
        const fields = ['chain', 'network', 'block_index', 'block_hash', 'ledger_hash',
            'actions_hash', 'contract_hash', 'checkpoint_seq', 'snapshot_block', 'state_root',
            'state_root_version', 'block_merkle_root', 'block_merkle_version'];
        const wire = Object.assign({}, scalar);
        for (const field of fields) wire[field] = [wire[field]];
        wire.validator_signatures = JSON.parse(wire.validator_signatures);
        const context = { network: 'mainnet', resolveCapabilityValidators: async () =>
            signers.map((signer, index) => ({
                signing_pubkey: signer.getPubkeyHex(), source: 'source-' + index, amount: '1'
            })) };
        const verdict = await checkpointVerifier.verifyStateCheckpointCatchupRow(wire, context);
        expect(verdict).to.deep.include({ ok: true });
        const write = sinon.stub().resolves({ affectedRows: 1 });
        await storeVerifiedRow({ createStateCheckpoint: write }, 'state_checkpoints', verdict.row);
        expect(write.calledOnce).to.equal(true);
        expect(write.firstCall.args.every(value => value === null || typeof value !== 'object')).to.equal(true);
        expect(checkpointMethods.normalizeCheckpoint(wire)).to.deep.include({
            chain: 'BTC', network: 'mainnet', block_index: 91
        });
    });
});
