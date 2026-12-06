'use strict';

// Copyright © 2025-2026 Dankest, LLC
// SPDX-License-Identifier: AGPL-3.0-or-later

const { expect } = require('chai');
const ValidatorIdentity = require('../../../../src/validators/identity.js');
const checkpointForms = require('../../../../src/anchor/checkpoint_engine/canonical_forms.js');
const attestMethods = require('../../../../src/anchor/publisher/attest_round.js');
const archiveAttestMethods = require('../../../../src/anchor/publisher/archive/attest.js');
const rewardMethods = require('../../../../src/anchor/publisher/reward.js');
const ar = require('../../../../src/consensus/gates/anchor_reward_gate.js');
const remoteTokens = require('../../../../src/cross_chain/remote_token_snapshots.js');
const admissionHeight = require('../../../../src/lib/admission_height.js');
const gateRegistry = require('../../../../src/consensus/gate_registry.js');
const proxyquire = require('proxyquire');
const MODULE_PATH = require.resolve('../../../../src/peers/hub_db/catchup_verifiers.js');
const EXPECTED_TABLES = [
    'price_snapshots',
    'oracle_prices',
    'cross_chain_matches',
    'capability_snapshots',
    'cross_chain_calls',
    'state_checkpoints',
    'anchor_reward_attestations',
    'attestation_responses',
    'bridge_transfers',
    'policy_snapshots',
    'list_snapshots',
    'remote_token_snapshots'
];
const BUILT_IN_TABLES = [
    'state_checkpoints',
    'anchor_reward_attestations',
    'remote_token_snapshots'
];

function identities(count) {
    return Array.from({ length: count }, () => {
        const pair = ValidatorIdentity.generate();
        return new ValidatorIdentity(pair.privkeyHex);
    });
}
function checkpointRow(snapshotBlock) {
    return {
        chain: 'BTC', network: 'mainnet', block_index: 91,
        block_hash: 'block', ledger_hash: 'ledger', actions_hash: 'actions',
        contract_hash: 'contract', checkpoint_seq: snapshotBlock,
        snapshot_block: snapshotBlock, state_root: null,
        state_root_version: null, block_merkle_root: null,
        block_merkle_version: null
    };
}
function checkpointHub(signers, network) {
    const validators = signers.map(s => ({
        pubkey: s.getPubkeyHex(), source: '', weight: '1', amount: '1'
    }));
    const calls = [];
    return {
        calls,
        stateCheckpoints: {
            network: network || 'mainnet',
            normalizeCheckpoint: row => Object.assign({}, row),
            assertCheckpointNetwork(cp) {
                if(cp.network !== this.network) throw new Error('network mismatch');
            },
            async resolveCapabilityValidators(capability, block) {
                calls.push({ capability, block });
                return validators;
            }
        }
    };
}
function signCheckpoint(row, signers) {
    const canonical = checkpointForms.canonicalCheckpoint(row);
    row.validator_signatures = JSON.stringify(signers.map(s => ({
        pubkey: s.getPubkeyHex(), sig: s.sign(canonical)
    })));
    return row;
}
async function assertCheckpointCatchupWindow() {
    const keys = identities(4), validators = keys.map(key => ({ pubkey: key.getPubkeyHex(), amount: '1' })), harness = require('./helpers/peer_catchup_harness.js'); let indexerReads = 0, mirrorReads = 0, run = 0; const stored = [], db = { async findCapabilitySnapshotsBySnapshotBlock() { mirrorReads += 1; return validators.slice(0, 2); } }; const honest = ['BTC', 'LTC'].map(chain => signCheckpoint(Object.assign(checkpointRow(100), { chain }), keys.slice(0, 3))); const engine = checkpointHub(keys).stateCheckpoints; engine.indexerCall = async chain => honest.find(row => row.chain === chain); const hub = { db, network: 'mainnet', stateCheckpoints: engine, capabilitySnapshot: { async getSnapshot() { indexerReads += 1; return indexerReads === 1 ? { validators, truncated: false } : null; } } }; require('../../../../src/peers/hub_db/catchup_context.js').rememberCatchupHub(hub);
    const capabilityRows = keys.slice(0, 2).map(key => ({ snapshot_block: 100, capability: 'oracle_publish', signing_pubkey: key.getPubkeyHex(), source: '', amount: '1' })); const manager = harness.peerManager(true); manager.validatorPubkeys.set(harness.VALIDATOR_ADDR, keys[0].getPubkeyHex()); manager.effectiveSignerSet = new Set([keys[0].getPubkeyHex().toLowerCase()]); const catchup = harness.makeCatchup({ db, hub, network: 'mainnet', peerManager: manager, tables: ['capability_snapshots', 'state_checkpoints'], indexerReadIntervalMs: 0, hasRow: async () => false, storeRow: async (table, row) => stored.push({ table, row }), getVerifier: table => table === 'capability_snapshots' ? require('../../../../src/oracle/price_aggregator/capability_catchup_verifier.js').verifyCapabilitySnapshotRow : require(MODULE_PATH).getCatchupVerifier(table), fetchPage: async (peer, table) => ({ table, schema_version: require('../../../../src/hub_schema_version.js').HUB_SCHEMA_VERSION, rows: [Object.assign({ id: run + 1 }, table === 'capability_snapshots' ? capabilityRows[run] : honest[run])] }) });
    await catchup.run(); run = 1; await catchup.run(); const verify = require(MODULE_PATH).getCatchupVerifier('state_checkpoints'), unseededDb = { async findCapabilitySnapshotsBySnapshotBlock() { mirrorReads += 1; return validators.slice(0, 2); } }; expect(indexerReads).to.equal(2); expect(stored.filter(entry => entry.table === 'state_checkpoints').map(entry => entry.row.chain)).to.deep.equal(['BTC', 'LTC']); expect(await verify(honest[0], { db: unseededDb, network: 'mainnet', authenticated: true, readCapabilitySnapshot: async () => null })).to.deep.include({ ok: false, retry: true }); expect(mirrorReads).to.equal(0);
}

async function assertCheckpointCountQuorum() { const keys = identities(4), hub = checkpointHub(keys), row = signCheckpoint(checkpointRow(100), keys.slice(0, 3)), verify = require(MODULE_PATH).getCatchupVerifier('state_checkpoints'); expect(await verify(row, hub)).to.deep.include({ ok: true }); expect(hub.calls).to.deep.equal([{ capability: 'oracle_publish', block: 100 }]); row.validator_signatures = JSON.stringify(JSON.parse(row.validator_signatures).slice(0, 2)); expect(await verify(row, hub)).to.deep.include({ ok: false }); }
function capabilityDb(signers, amounts) {
    const calls = [];
    return {
        calls,
        async findCapabilitySnapshotsBySnapshotBlock(block, capability) {
            calls.push({ block, capability });
            return signers.map((s, index) => ({
                signing_pubkey: s.getPubkeyHex(),
                source: amounts ? 'source-' + index : '',
                amount: amounts ? amounts[index] : '1'
            }));
        }
    };
}
function rewardHub(signers, network) {
    const signingSet = signers.map(s => ({
        pubkey: s.getPubkeyHex(), source: '', amount: '1'
    }));
    const calls = [];
    return {
        calls,
        signingSet,
        stateAnchorPublisher: {
            network: network || 'mainnet',
            attestationCanonical: attestMethods.attestationCanonical,
            archiveAttestationCanonical: archiveAttestMethods.archiveAttestationCanonical,
            federationQuorumMet: rewardMethods.federationQuorumMet,
            async resolveCapabilitySet(capability, block, resolvedNetwork) {
                calls.push({ capability, block, network: resolvedNetwork });
                return signingSet;
            }
        }
    };
}
function rewardRow(type, snapshotBlock, publisher) {
    return {
        chain: type === 'anchor_bundle' ? 'DOGE' : 'BTC', network: 'mainnet',
        reward_type: type, round_reference: type === 'anchor_bundle' ? snapshotBlock : 7,
        snapshot_block: snapshotBlock, publisher,
        reward_amount: type === 'anchor_bundle' ? ar.ANCHOR_REWARD_AMOUNT : ar.ARCHIVE_REWARD_AMOUNT
    };
}

function signReward(row, signers, publisher) {
    const canonical = row.reward_type === 'anchor_bundle'
        ? attestMethods.attestationCanonical.call({}, row, publisher)
        : archiveAttestMethods.archiveAttestationCanonical.call({}, row, row.round_reference, publisher);
    row.publisher_attestations = JSON.stringify(signers.map(s => ({
        pubkey: s.getPubkeyHex(), sig: s.sign(canonical)
    })));
    return row;
}

function finalizedRemoteTokenRow(signers, signatureCount, overrides) {
    const offer = { give_tick: 'REMOTE', give_decimals: 8,
        give_owner: 'owner-address', action_index: 7 };
    const row = Object.assign(remoteTokens.buildRemoteTokenSnapshot('mainnet', 1, 'doge', offer),
        { finalizing_view: 3, status: 'finalized' }, overrides);
    const admissionActive = gateRegistry.activeAt(
        remoteTokens.REMOTE_TOKEN_ADMISSION_KEY, row.network, null, row.snapshot_block, null);
    Object.assign(row, admissionActive
        ? admissionHeight.admitBlocksToColumns({ BTC: 5, DOGE: 5, LTC: 5 })
        : {});
    const canonical = remoteTokens.canonicalRemoteTokenSnapshot(row, row.finalizing_view);
    row.validator_signatures = JSON.stringify(signers.slice(0, signatureCount).map(signer => ({
        pubkey: signer.getPubkeyHex(), sig: signer.sign(canonical)
    })));
    return row;
}

function remoteTokenContext(signers) {
    return { resolveCapabilityValidators: async () => signers.map(signer => ({
        pubkey: signer.getPubkeyHex(), source: '', amount: '1'
    })) };
}

async function assertRemoteTokenContentVerification(registry) {
    const signers = identities(4);
    const context = remoteTokenContext(signers);
    const verify = registry.getCatchupVerifier('remote_token_snapshots');
    const row = finalizedRemoteTokenRow(signers, 3);
    expect(await verify(row, context)).to.equal(true);
    expect(await verify(finalizedRemoteTokenRow(signers, 2), context)).to.equal(false);
    const forgedSignatures = JSON.parse(row.validator_signatures)
        .map(signature => Object.assign({}, signature, { sig: '0'.repeat(128) }));
    const forged = Object.assign({}, row, { validator_signatures: JSON.stringify(forgedSignatures) });
    expect(await verify(forged, context)).to.equal(false);
    expect(await verify(Object.assign({}, row, { owner: 'other-owner' }), context)).to.equal(false);
    expect(await verify(Object.assign({}, row, { status: 'pending' }), context)).to.equal(false);
}

async function assertRemoteTokenStoredMembership(registry) {
    const signers = identities(4);
    const db = capabilityDb(signers);
    const verify = registry.getCatchupVerifier('remote_token_snapshots');
    const row = finalizedRemoteTokenRow(signers, 3);
    expect(await verify(row, { db })).to.equal(true);
    expect(db.calls).to.deep.equal([{ block: 1, capability: 'cross_chain' }]);
    expect(await verify(row, {})).to.equal(false);

    const truncatedDb = capabilityDb(signers);
    const originalRead = truncatedDb.findCapabilitySnapshotsBySnapshotBlock;
    truncatedDb.findCapabilitySnapshotsBySnapshotBlock = async (...args) => {
        const validators = await originalRead(...args);
        validators.truncated = true;
        return validators;
    };
    expect(await verify(row, { db: truncatedDb })).to.equal(false);
}

describe('catch-up verifier registry', function () {
    let registry;

    beforeEach(function () {
        delete require.cache[MODULE_PATH];
        registry = proxyquire(MODULE_PATH, {
            './cross_chain_catchup_verifiers.js': {
                registerCrossChainCatchupVerifiers: () => {},
                '@noCallThru': true
            }
        });
    });

    afterEach(function () {
        delete require.cache[MODULE_PATH];
    });

    it('exports the immutable set of eleven mirrored table names', function () {
        expect(registry.MIRRORED_TABLES).to.deep.equal(EXPECTED_TABLES);
        expect(Object.isFrozen(registry.MIRRORED_TABLES)).to.equal(true);
    });

    it('registers and returns a verifier for every unclaimed mirrored table', function () {
        for (const table of EXPECTED_TABLES) {
            if (BUILT_IN_TABLES.includes(table)) {
                expect(registry.getCatchupVerifier(table)).to.be.a('function');
                continue;
            }
            const verifier = () => table;
            registry.registerCatchupVerifier(table, verifier);
            expect(registry.getCatchupVerifier(table)).to.equal(verifier);
        }
    });

    it('refuses an unknown table name', function () {
        expect(() => registry.registerCatchupVerifier('unknown_table', () => true))
            .to.throw('Unknown mirrored table: unknown_table');
        expect(registry.getCatchupVerifier('unknown_table')).to.equal(undefined);
    });

    it('refuses a second registration and preserves the first verifier', function () {
        const first = () => true;
        registry.registerCatchupVerifier('oracle_prices', first);

        expect(() => registry.registerCatchupVerifier('oracle_prices', () => false))
            .to.throw('Catch-up verifier already registered for table: oracle_prices');
        expect(registry.getCatchupVerifier('oracle_prices')).to.equal(first);
    });

    it('refuses a non-function verifier without reserving the table', function () {
        expect(() => registry.registerCatchupVerifier('cross_chain_matches', null))
            .to.throw(TypeError, 'Catch-up verifier must be a function');

        const verifier = () => true;
        registry.registerCatchupVerifier('cross_chain_matches', verifier);
        expect(registry.getCatchupVerifier('cross_chain_matches')).to.equal(verifier);
    });
});

describe('state checkpoint catch-up verifier', function () {
    let registry;

    before(function () {
        registry = require(MODULE_PATH);
    });

    it('stores honest rows after null future reads without sizing quorum from partial mirrors', assertCheckpointCatchupWindow);

    it('accepts a checkpoint only with a valid count quorum from its height', assertCheckpointCountQuorum);

    it('rejects checkpoint signature replay, duplication, malformed proof, and network drift', async function () {
        const keys = identities(4);
        const hub = checkpointHub(keys);
        const verify = registry.getCatchupVerifier('state_checkpoints');
        const valid = signCheckpoint(checkpointRow(100), keys.slice(0, 3));
        const signatures = JSON.parse(valid.validator_signatures);

        const tampered = Object.assign({}, valid, { block_hash: 'other' });
        expect(await verify(tampered, hub)).to.deep.include({ ok: false });
        const duplicated = Object.assign({}, valid, { validator_signatures: JSON.stringify([signatures[0], signatures[0]]) });
        expect(await verify(duplicated, hub)).to.deep.include({ ok: false });
        expect(await verify(Object.assign({}, valid, { validator_signatures: '{' }), hub)).to.deep.include({ ok: false });
        expect(await verify(Object.assign({}, valid, { network: 'testnet' }), hub)).to.deep.include({ ok: false });
    });

    it('uses the live stake-weighted checkpoint threshold and fails closed on truncation', async function () {
        const keys = identities(3);
        const hub = checkpointHub(keys, 'testnet');
        const validators = await hub.stateCheckpoints.resolveCapabilityValidators('oracle_publish', 12);
        validators.forEach((v, i) => { v.source = 'source-' + i; v.weight = ['70', '20', '10'][i]; });
        const verify = registry.getCatchupVerifier('state_checkpoints');
        const row = signCheckpoint(Object.assign(checkpointRow(12), { network: 'testnet' }), [keys[0]]);

        expect(await verify(row, hub)).to.deep.include({ ok: true });
        validators.truncated = true;
        expect(await verify(row, hub)).to.deep.include({ ok: false });
    });

});

describe('anchor reward catch-up verifier', function () {
    let registry;

    before(function () {
        registry = require(MODULE_PATH);
    });

    it('accepts bundle and archive reward attestations only with their valid count quorum', async function () {
        const keys = identities(4);
        const hub = rewardHub(keys);
        const verify = registry.getCatchupVerifier('anchor_reward_attestations');
        const bundle = signReward(rewardRow('anchor_bundle', 100, keys[0].getPubkeyHex()), keys.slice(0, 3), keys[0].getPubkeyHex());
        const archive = signReward(rewardRow('anchor_archive', 100, keys[0].getPubkeyHex()), keys.slice(0, 3), keys[0].getPubkeyHex());

        expect(await verify(bundle, hub)).to.equal(true);
        expect(await verify(archive, hub)).to.equal(true);
        expect(hub.calls).to.deep.equal([
            { capability: 'oracle_publish', block: 100, network: 'mainnet' },
            { capability: 'oracle_publish', block: 100, network: 'mainnet' }
        ]);
    });

    it('rejects short, replayed, and semantically malformed reward attestations', async function () {
        const keys = identities(4);
        const hub = rewardHub(keys);
        const verify = registry.getCatchupVerifier('anchor_reward_attestations');
        const row = signReward(rewardRow('anchor_bundle', 100, keys[0].getPubkeyHex()), keys.slice(0, 3), keys[0].getPubkeyHex());
        const signatures = JSON.parse(row.publisher_attestations);

        expect(await verify(Object.assign({}, row, { publisher_attestations: JSON.stringify(signatures.slice(0, 2)) }), hub)).to.equal(false);
        expect(await verify(Object.assign({}, row, { snapshot_block: 101, round_reference: 101 }), hub)).to.equal(false);
        expect(await verify(Object.assign({}, row, { round_reference: 99 }), hub)).to.equal(false);
        expect(await verify(Object.assign({}, row, { reward_amount: '999' }), hub)).to.equal(false);
        expect(await verify(Object.assign({}, row, { publisher: identities(1)[0].getPubkeyHex() }), hub)).to.equal(false);
    });

    it('uses the live stake-weighted reward threshold and fails closed on truncation', async function () {
        const keys = identities(3);
        const hub = rewardHub(keys, 'testnet');
        hub.signingSet.forEach((v, i) => {
            v.source = 'source-' + i;
            v.amount = ['70', '20', '10'][i];
        });
        const verify = registry.getCatchupVerifier('anchor_reward_attestations');
        const row = Object.assign(rewardRow('anchor_bundle', 12, keys[0].getPubkeyHex()), { network: 'testnet' });
        signReward(row, [keys[0]], keys[0].getPubkeyHex());

        expect(await verify(row, hub)).to.equal(true);
        hub.signingSet.truncated = true;
        expect(await verify(row, hub)).to.equal(false);
    });

});

describe('signed-row verifiers in the catch-up framework', function () {
    let registry;

    before(function () {
        registry = require(MODULE_PATH);
    });

    it('verifies checkpoints from the database context without a live engine', async function () {
        const keys = identities(4);
        const db = capabilityDb(keys);
        const verify = registry.getCatchupVerifier('state_checkpoints');
        const row = signCheckpoint(checkpointRow(100), keys.slice(0, 3));

        expect(await verify(row, { table: 'state_checkpoints', peer: 'peer', db })).to.deep.include({ ok: true });
        expect(db.calls).to.deep.equal([{ block: 100, capability: 'oracle_publish' }]);
        expect(await verify(row, { table: 'state_checkpoints', peer: 'peer' })).to.deep.include({ ok: false });

        const weightedDb = capabilityDb(keys.slice(0, 3), ['70', '20', '10']);
        const weighted = signCheckpoint(
            Object.assign(checkpointRow(12), { network: 'testnet' }), [keys[0]]);
        expect(await verify(weighted, { db: weightedDb })).to.deep.include({ ok: true });

        await assertRemoteTokenContentVerification(registry);
    });

    it('verifies rewards from the database context and production canonical', async function () {
        const keys = identities(4);
        const db = capabilityDb(keys);
        const verify = registry.getCatchupVerifier('anchor_reward_attestations');
        const publisher = keys[0].getPubkeyHex();
        const row = signReward(rewardRow('anchor_bundle', 100, publisher), keys.slice(0, 3), publisher);
        const context = {
            table: 'anchor_reward_attestations', peer: 'peer', db,
            attestationCanonical: () => 'substitute-canonical'
        };

        expect(await verify(row, context)).to.equal(true);
        expect(db.calls).to.deep.equal([{ block: 100, capability: 'oracle_publish' }]);
        expect(await verify(row, { table: 'anchor_reward_attestations', peer: 'peer' })).to.equal(false);

        const weightedDb = capabilityDb(keys.slice(0, 3), ['70', '20', '10']);
        const weighted = Object.assign(rewardRow('anchor_bundle', 12, publisher), { network: 'testnet' });
        signReward(weighted, [keys[0]], publisher);
        expect(await verify(weighted, { db: weightedDb })).to.equal(true);

        await assertRemoteTokenStoredMembership(registry);
    });
});
