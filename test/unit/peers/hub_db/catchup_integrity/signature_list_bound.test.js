'use strict';

// Copyright © 2025-2026 Dankest, LLC
// SPDX-License-Identifier: AGPL-3.0-or-later

const { expect } = require('chai');
const sinon = require('sinon');
const fs = require('node:fs');
const path = require('node:path');
const ValidatorIdentity = require('../../../../../src/validators/identity.js');
const checkpointMethods = require('../../../../../src/anchor/checkpoint_engine/sign.js');
const canonicalForms = require('../../../../../src/anchor/checkpoint_engine/canonical_forms.js');
const attestMethods = require('../../../../../src/anchor/publisher/attest_round.js');
const rewardGate = require('../../../../../src/consensus/gates/anchor_reward_gate.js');
const remoteTokens = require('../../../../../src/cross_chain/remote_token_snapshots.js');
const admissionHeight = require('../../../../../src/lib/admission_height.js');
const registry = require('../../../../../src/peers/hub_db/catchup_verifiers.js');
const { boundedMemberSignatures } = require('../../../../../src/lib/bounded_member_signatures.js');
const { verifyStateCheckpointCatchupRow } =
    require('../../../../../src/anchor/checkpoint_engine/catchup_verifier.js');

function identities(count){
    return Array.from({ length: count }, () =>
        new ValidatorIdentity(ValidatorIdentity.generate().privkeyHex));
}

function checkpoint(signatures){
    const row = {
        chain: 'BTC', network: 'mainnet', block_index: 91,
        block_hash: '11'.repeat(32), ledger_hash: '22'.repeat(32),
        actions_hash: '33'.repeat(32), contract_hash: '44'.repeat(32),
        checkpoint_seq: 1000000, snapshot_block: 1000000,
        state_root: '55'.repeat(32), state_root_version: 1,
        block_merkle_root: '66'.repeat(32), block_merkle_version: 1,
        validator_signatures: JSON.stringify(signatures)
    };
    return row;
}

function validatorRows(members){
    return members.map((member, index) => ({
        pubkey: member.getPubkeyHex(), signing_pubkey: member.getPubkeyHex(),
        source: 'source-' + index, amount: '1'
    }));
}

function oversizedSignatures(member){
    return Array.from({ length: 10 }, () => ({
        pubkey: member.getPubkeyHex(), sig: '11'.repeat(64)
    }));
}

describe('catch-up member signature work bound', function () {
    afterEach(function () { sinon.restore(); });

    it('rejects an oversized list before signature verification', function () {
        const members = identities(4);
        const allowed = new Set(members.map(member => member.getPubkeyHex()));
        const verify = sinon.spy(ValidatorIdentity, 'verify');
        const signatures = Array.from({ length: 1000 }, () => ({
            pubkey: members[0].getPubkeyHex(), sig: '11'.repeat(64)
        }));
        expect(boundedMemberSignatures(signatures, allowed, 'canonical')).to.equal(null);
        expect(verify.callCount).to.equal(0);
    });

    it('attempts each member at most once and preserves valid signature bytes', function () {
        const members = identities(4);
        const allowed = new Set(members.map(member => member.getPubkeyHex()));
        const canonical = 'bounded signature canonical';
        const validSig = members[1].sign(canonical).toUpperCase();
        const signatures = [
            { pubkey: members[0].getPubkeyHex(), sig: '11'.repeat(64) },
            { pubkey: members[0].getPubkeyHex(), sig: members[0].sign(canonical) },
            { pubkey: members[1].getPubkeyHex(), sig: validSig }
        ];
        const verify = sinon.spy(ValidatorIdentity, 'verify');
        expect(boundedMemberSignatures(signatures, allowed, canonical)).to.deep.equal([
            { pubkey: members[1].getPubkeyHex(), sig: validSig }
        ]);
        expect(verify.callCount).to.equal(2);
    });
});

describe('catch-up oversized checkpoint and reward signature lists', function () {
    afterEach(function () { sinon.restore(); });

    it('refuses an oversized checkpoint row without verifying a signature', async function () {
        const members = identities(4);
        const signatures = Array.from({ length: 1000 }, () => ({
            pubkey: members[0].getPubkeyHex(), sig: '11'.repeat(64)
        }));
        const engine = {
            network: 'mainnet', normalizeCheckpoint: checkpointMethods.normalizeCheckpoint,
            assertCheckpointNetwork: checkpointMethods.assertCheckpointNetwork,
            resolveCapabilityValidators: async () => members.map((member, index) => ({
                signing_pubkey: member.getPubkeyHex(), source: 'source-' + index, amount: '1'
            }))
        };
        const verify = sinon.spy(ValidatorIdentity, 'verify');
        const verdict = await verifyStateCheckpointCatchupRow(
            checkpoint(signatures), { stateCheckpoints: engine });
        expect(verdict).to.deep.equal({ ok: false,
            reason: 'checkpoint signature list exceeds member bound' });
        expect(verify.callCount).to.equal(0);
    });

    it('refuses an oversized anchor reward row without verifying a signature', async function () {
        const members = identities(4);
        const row = {
            chain: 'DOGE', network: 'mainnet', reward_type: 'anchor_bundle',
            round_reference: 100, snapshot_block: 100,
            publisher: members[0].getPubkeyHex(), reward_amount: rewardGate.ANCHOR_REWARD_AMOUNT,
            publisher_attestations: JSON.stringify(oversizedSignatures(members[0]))
        };
        const verify = sinon.spy(ValidatorIdentity, 'verify');
        const accepted = await registry.getCatchupVerifier('anchor_reward_attestations')(row, {
            resolveCapabilitySet: async () => validatorRows(members)
        });
        expect(accepted).to.equal(false);
        expect(verify.callCount).to.equal(0);
    });

});

describe('catch-up oversized cross-chain signature lists', function () {
    afterEach(function () { sinon.restore(); });

    it('refuses an oversized remote token row without verifying a signature', async function () {
        const members = identities(4);
        const row = Object.assign(remoteTokens.buildRemoteTokenSnapshot('mainnet', 1, 'doge', {
            give_tick: 'REMOTE', give_decimals: 8, give_owner: 'owner-address', action_index: 7
        }), {
            finalizing_view: 3, status: 'finalized',
            validator_signatures: JSON.stringify(oversizedSignatures(members[0]))
        }, admissionHeight.admitBlocksToColumns({ BTC: 5, DOGE: 5, LTC: 5 }));
        const verify = sinon.spy(ValidatorIdentity, 'verify');
        const accepted = await registry.getCatchupVerifier('remote_token_snapshots')(row, {
            resolveCapabilityValidators: async () => validatorRows(members)
        });
        expect(accepted).to.equal(false);
        expect(verify.callCount).to.equal(0);
    });

    it('refuses an oversized cross-chain row without verifying a signature', async function () {
        const members = identities(4);
        const row = {
            status: 'finalized', snapshot_block: 1, network: 'regtest', finalizing_view: 2,
            snapshot_id: 'f'.repeat(64), home_chain: 'BTC', home_list_index: 11,
            list_type: 'allow', seq: 3, kind: 'full', origin_block: 901,
            members_hash: '1'.repeat(64), meta_hash: '2'.repeat(64),
            admit_blocks: { BTC: 100, DOGE: 200, LTC: 300 },
            validator_signatures: JSON.stringify(oversizedSignatures(members[0]))
        };
        const verify = sinon.spy(ValidatorIdentity, 'verify');
        const accepted = await registry.getCatchupVerifier('list_snapshots')(row, {
            resolveCapabilityValidators: async () => validatorRows(members)
        });
        expect(accepted).to.equal(false);
        expect(verify.callCount).to.equal(0);
    });

});

describe('catch-up member signature hex shape', function () {
    afterEach(function () { sinon.restore(); });

    it('keeps a padded member signature unless the caller requires hex shape', function () {
        const members = identities(2);
        const allowed = new Set(members.map(member => member.getPubkeyHex()));
        const canonical = 'padded signature canonical';
        const padded = members[0].sign(canonical) + 'zz';
        const signatures = [{ pubkey: members[0].getPubkeyHex(), sig: padded }];
        expect(boundedMemberSignatures(signatures, allowed, canonical)).to.deep.equal([
            { pubkey: members[0].getPubkeyHex(), sig: padded }
        ]);
        const verify = sinon.spy(ValidatorIdentity, 'verify');
        expect(boundedMemberSignatures(signatures, allowed, canonical,
            { requireHexShape: true })).to.deep.equal([]);
        expect(verify.callCount).to.equal(0);
    });

    it('accepts a checkpoint whose pivotal member signature carries a non-hex suffix', async function () {
        const members = identities(4);
        const unsigned = checkpoint([]);
        const canonical = canonicalForms.canonicalCheckpoint(
            checkpointMethods.normalizeCheckpoint(unsigned));
        const signatures = members.slice(0, 3).map(member => ({
            pubkey: member.getPubkeyHex(), sig: member.sign(canonical)
        }));
        signatures[2].sig += 'zz';
        const engine = {
            network: 'mainnet', normalizeCheckpoint: checkpointMethods.normalizeCheckpoint,
            assertCheckpointNetwork: checkpointMethods.assertCheckpointNetwork,
            resolveCapabilityValidators: async () => validatorRows(members)
        };
        const verdict = await verifyStateCheckpointCatchupRow(
            checkpoint(signatures), { stateCheckpoints: engine });
        expect(verdict.ok, verdict.reason).to.equal(true);
    });

});

describe('catch-up padded signature parity', function () {
    it('accepts an anchor reward whose pivotal attestation carries a non-hex suffix', async function () {
        const members = identities(4);
        const publisher = members[0].getPubkeyHex();
        const row = {
            chain: 'DOGE', network: 'mainnet', reward_type: 'anchor_bundle',
            round_reference: 100, snapshot_block: 100,
            publisher, reward_amount: rewardGate.ANCHOR_REWARD_AMOUNT
        };
        const canonical = attestMethods.attestationCanonical.call({}, row, publisher);
        const signatures = members.slice(0, 3).map(member => ({
            pubkey: member.getPubkeyHex(), sig: member.sign(canonical)
        }));
        signatures[2].sig += 'zz';
        row.publisher_attestations = JSON.stringify(signatures);
        const accepted = await registry.getCatchupVerifier('anchor_reward_attestations')(row, {
            resolveCapabilitySet: async () => validatorRows(members)
        });
        expect(accepted).to.equal(true);
    });

    it('still refuses a remote token row whose pivotal signature carries a non-hex suffix', async function () {
        const members = identities(4);
        const row = Object.assign(remoteTokens.buildRemoteTokenSnapshot('mainnet', 1, 'doge', {
            give_tick: 'REMOTE', give_decimals: 8, give_owner: 'owner-address', action_index: 7
        }), { finalizing_view: 3, status: 'finalized' },
        admissionHeight.admitBlocksToColumns({ BTC: 5, DOGE: 5, LTC: 5 }));
        const canonical = remoteTokens.canonicalRemoteTokenSnapshot(row, 3);
        const signatures = members.slice(0, 3).map(member => ({
            pubkey: member.getPubkeyHex(), sig: member.sign(canonical)
        }));
        const verifier = registry.getCatchupVerifier('remote_token_snapshots');
        const context = { resolveCapabilityValidators: async () => validatorRows(members) };
        row.validator_signatures = JSON.stringify(signatures);
        expect(await verifier(row, context)).to.equal(true);
        signatures[2].sig += 'zz';
        row.validator_signatures = JSON.stringify(signatures);
        expect(await verifier(row, context)).to.equal(false);
    });

});

describe('catch-up signature-list verifier wiring', function () {
    it('routes every catch-up signature-list verifier through the shared bound', function () {
        const root = path.resolve(__dirname, '../../../../..');
        const files = [
            'src/anchor/checkpoint_engine/catchup_verifier.js',
            'src/anchor/publisher/reward_catchup_verifier.js',
            'src/peers/hub_db/catchup_verifiers.js',
            'src/peers/hub_db/cross_chain_catchup_verifiers.js'
        ];
        for(const file of files){
            const source = fs.readFileSync(path.join(root, file), 'utf8');
            expect(source, file).to.include('boundedMemberSignatures(');
        }
    });
});
