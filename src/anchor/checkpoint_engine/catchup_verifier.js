'use strict';

// Copyright © 2025-2026 Dankest, LLC
// SPDX-License-Identifier: AGPL-3.0-or-later

const swq = require('../../consensus/stake_weighted_quorum.js');
const { bftQuorumOrSingle } = require('../../lib/bft_quorum.js');
const { boundedMemberSignatures } = require('../../lib/bounded_member_signatures.js');
const canonicalForms = require('./canonical_forms.js');
const checkpointMethods = require('./sign.js');
const { refusal, retryableRefusal, validatorLookupFailure } = require('../../peers/hub_db/catchup_verdicts.js');
const {
    authoritativeCapabilitySnapshot,
    rememberAuthoritativeCapabilitySnapshot,
    catchupHub
} = require('../../peers/hub_db/catchup_context.js');

function parseSignatures(value){
    if(Array.isArray(value)) return value;
    if(typeof value !== 'string') return null;
    try {
        const parsed = JSON.parse(value);
        return Array.isArray(parsed) ? parsed : null;
    } catch(_e){
        return null;
    }
}

// The row to persist uses the normalized checkpoint and only verified signatures.
// Commitment roots below their gate remain unsigned wire values; archive comparison
// ignores those columns there while retaining the fixed DB shape.
function canonicalRow(row, checkpoint, verified){
    return Object.assign({}, row, checkpoint, {
        state_root: checkpoint.state_root || null,
        block_merkle_root: checkpoint.block_merkle_root || null,
        rules_digest: checkpoint.rules_digest || null,
        validator_signatures: JSON.stringify(verified)
    });
}

function hubFromContext(context){
    if(!context) return null;
    if(context.hub) return context.hub;
    if(context.stateCheckpoints) return context;
    return catchupHub(context);
}

function checkpointEngine(context){
    const hub = hubFromContext(context);
    return hub && hub.stateCheckpoints;
}

function normalizeValidators(rows){
    const validators = (rows || []).map(row => ({
        pubkey: String(row && (row.pubkey || row.signing_pubkey) || '').toLowerCase(),
        source: String(row && row.source != null ? row.source : ''),
        weight: String(row && row.weight != null ? row.weight : row && row.amount)
    }));
    if(rows && rows.truncated === true) validators.truncated = true;
    return validators;
}

function normalizeSnapshot(snapshot){
    const validators = normalizeValidators(snapshot && snapshot.validators);
    if(snapshot && snapshot.truncated === true) validators.truncated = true;
    return validators;
}

function canonicalFromLocalBlock(checkpoint, block){
    return canonicalForms.canonicalCheckpoint({
        chain: checkpoint.chain,
        network: String(block.network || ''),
        block_index: Number(block.block_index),
        block_hash: String(block.block_hash || '').toLowerCase(),
        ledger_hash: String(block.ledger_hash || '').toLowerCase(),
        actions_hash: String(block.actions_hash || '').toLowerCase(),
        contract_hash: String(block.contract_hash || '').toLowerCase(),
        checkpoint_seq: checkpoint.checkpoint_seq,
        snapshot_block: checkpoint.snapshot_block,
        state_root: block.state_root == null ? null : String(block.state_root).toLowerCase(),
        state_root_version: block.state_root_version == null ? null : Number(block.state_root_version),
        block_merkle_root: block.block_merkle_root == null ? null : String(block.block_merkle_root).toLowerCase(),
        block_merkle_version: block.block_merkle_version == null ? null : Number(block.block_merkle_version),
        supersedes_from: checkpoint.supersedes_from,
        rules_digest: checkpoint.rules_digest
    });
}

async function corroborateAuthenticatedRow(checkpoint, context, engine){
    if(!context || context.authenticated !== true) return { ok: true };
    if(!engine || typeof engine.indexerCall !== 'function')
        return retryableRefusal('local checkpoint verifier is unavailable');
    let block;
    try {
        block = await engine.indexerCall(
            checkpoint.chain, 'getblockhashes', { block_index: checkpoint.block_index });
    } catch(error){
        return retryableRefusal('local checkpoint read failed: ' +
            String(error && error.message ? error.message : error));
    }
    if(!block || block.error || block.block_index == null)
        return retryableRefusal('local checkpoint block is unavailable');
    if(canonicalFromLocalBlock(checkpoint, block) !== canonicalForms.canonicalCheckpoint(checkpoint))
        return refusal('checkpoint does not match the local indexed block');
    return { ok: true };
}

async function resolveValidators(context, engine, snapshotBlock, weighted){
    if(!context || context.authenticated !== true){
        if(context && typeof context.resolveCapabilityValidators === 'function')
            return normalizeValidators(await context.resolveCapabilityValidators('oracle_publish', snapshotBlock));
        if(engine && typeof engine.resolveCapabilityValidators === 'function')
            return normalizeValidators(await engine.resolveCapabilityValidators('oracle_publish', snapshotBlock));
        const hub = hubFromContext(context);
        const db = (context && context.db) || (hub && hub.db);
        if(db && typeof db.findCapabilitySnapshotsBySnapshotBlock === 'function')
            return normalizeValidators(await db.findCapabilitySnapshotsBySnapshotBlock(
                snapshotBlock, 'oracle_publish'));
    }
    const method = weighted ? 'getWeightSnapshot' : 'getSnapshot';
    let snapshot = authoritativeCapabilitySnapshot(context, method, 'oracle_publish', snapshotBlock);
    if(!snapshot && context && context.authenticated === true &&
        typeof context.readCapabilitySnapshot === 'function'){
        snapshot = await context.readCapabilitySnapshot(method, 'oracle_publish', snapshotBlock);
        rememberAuthoritativeCapabilitySnapshot(
            context, method, 'oracle_publish', snapshotBlock, snapshot);
    }
    if(snapshot) return normalizeSnapshot(snapshot);
    const unavailable = [];
    unavailable.authoritativeUnavailable = true;
    return unavailable;
}

async function verifyStateCheckpointCatchupRow(row, context){
    if(!row) return refusal('malformed state checkpoint row');
    try {
        const engine = checkpointEngine(context);
        const deploymentNetwork = context && context.network != null ? String(context.network) : '';
        const normalize = engine && typeof engine.normalizeCheckpoint === 'function'
            ? engine.normalizeCheckpoint : checkpointMethods.normalizeCheckpoint;
        const normalized = normalize.call(engine || {}, row);
        const signatures = parseSignatures(row.validator_signatures);
        if(!normalized) return refusal('malformed state checkpoint row');
        if(!signatures) return refusal('malformed state checkpoint signatures');
        const checkpoint = Object.assign({}, normalized, {
            supersedes_from: row.supersedes_from == null ? null : Number(row.supersedes_from),
            rules_digest: row.rules_digest == null ? null : String(row.rules_digest).toLowerCase()
        });
        if(engine && typeof engine.assertCheckpointNetwork === 'function')
            engine.assertCheckpointNetwork(checkpoint, 'catch-up');
        else if(deploymentNetwork && checkpoint.network !== deploymentNetwork)
            return refusal('checkpoint network does not match deployment network');
        if(Number(checkpoint.checkpoint_seq) !== canonicalForms.deriveCheckpointSeq(checkpoint.snapshot_block))
            return refusal('checkpoint sequence does not match snapshot block');
        if(canonicalForms.isRootless(checkpoint))
            return refusal('checkpoint has no required light-client roots');
        const corroborated = await corroborateAuthenticatedRow(checkpoint, context, engine);
        if(!corroborated.ok) return corroborated;
        let validators;
        const quorumNetwork = (engine ? String(engine.network || '') : deploymentNetwork) || checkpoint.network;
        const weighted = swq.isStakeWeightedQuorumActive(checkpoint.snapshot_block, quorumNetwork);
        try {
            validators = await resolveValidators(context, engine, checkpoint.snapshot_block, weighted);
        } catch(error){
            return validatorLookupFailure(checkpoint.snapshot_block, error);
        }
        if(!Array.isArray(validators) || validators.length === 0){
            const verdict = refusal('no authoritative validator set for snapshot_block ' +
                Number(checkpoint.snapshot_block));
            return validators && validators.authoritativeUnavailable === true
                ? Object.assign(verdict, { retry: true }) : verdict;
        }
        if(validators.truncated === true)
            return refusal('authoritative validator set is truncated');
        const members = new Set(validators.map(v => String(v.pubkey).toLowerCase()));
        const verified = boundedMemberSignatures(
            signatures, members, canonicalForms.canonicalCheckpoint(checkpoint));
        if(verified === null) return refusal('checkpoint signature list exceeds member bound');
        const signers = new Set(verified.map(entry => entry.pubkey));
        // Catch-up gates quorum on the record's network when the hub has none, the rule the indexer
        // applies; the engine only supplies the network guard and the validator set here.
        const quorumMet = weighted
            ? swq.meetsStakeThreshold(validators, signers)
            : signers.size >= bftQuorumOrSingle(validators.length, 1);
        return quorumMet ? { ok: true, row: canonicalRow(row, checkpoint, verified) } : refusal('checkpoint signatures do not meet quorum');
    } catch(error){
        return refusal(error && error.message ? error.message : String(error));
    }
}

module.exports = { verifyStateCheckpointCatchupRow, canonicalFromLocalBlock, corroborateAuthenticatedRow };
