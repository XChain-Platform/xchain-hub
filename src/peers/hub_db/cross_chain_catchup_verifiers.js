'use strict';

/*********************************************************************
 *
 * Copyright © 2025-2026 Dankest, LLC
 * Based on XChain Platform by Dankest, LLC - https://dankest.llc
 *
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * This file is part of XChain Platform. Licensed under the GNU Affero
 * General Public License v3.0 or later; see LICENSE.md. A commercial
 * license (without AGPL source-disclosure terms) is available -
 * contact legal@dankest.llc.
 *
 ********************************************************************/

const { boundedMemberSignatures } = require('../../lib/bounded_member_signatures.js');
const swq = require('../../consensus/stake_weighted_quorum.js');
const { bftQuorumOrSingle } = require('../../lib/bft_quorum.js');
const CrossChainDexEngine = require('../../cross_chain/dex_engine.js');
const CrossChainCallEngine = require('../../cross_chain/call_engine.js');
const CrossChainBridgeEngine = require('../../cross_chain/bridge_engine.js');
const { listSnapshotCanonical } = require('../../cross_chain/list/canonical.js');
const { refusal, validatorLookupFailure } = require('./catchup_verdicts.js');

const FALLBACK_ENGINES = Object.freeze({
    cross_chain_matches: Object.create(CrossChainDexEngine.prototype),
    cross_chain_calls: Object.create(CrossChainCallEngine.prototype),
    bridge_transfers: Object.create(CrossChainBridgeEngine.prototype),
    policy_snapshots: Object.create(CrossChainBridgeEngine.prototype),
    list_snapshots: { canonicalMatch: listSnapshotCanonical }
});

const HUB_ENGINE_FIELDS = Object.freeze({
    cross_chain_matches: 'crossChainDex',
    cross_chain_calls: 'crossChainCalls',
    bridge_transfers: 'crossChainBridge',
    policy_snapshots: 'crossChainBridge',
    list_snapshots: 'listShare'
});

function hubFromContext(context) {
    if (!context) return null;
    if (context.hub) return context.hub;
    return context.crossChainDex || context.crossChainCalls || context.crossChainBridge ||
        context.listShare ? context : null;
}

function engineFor(table, context) {
    const hub = hubFromContext(context);
    return (hub && hub[HUB_ENGINE_FIELDS[table]]) || FALLBACK_ENGINES[table];
}

function parseSignatures(value) {
    let signatures = value;
    if (!Array.isArray(signatures)) {
        try { signatures = JSON.parse(value || '[]'); }
        catch (_err) { return []; }
    }
    return Array.isArray(signatures) ? signatures : [];
}

function normalizeValidators(rows, weighted) {
    const validators = [];
    const seen = new Set();
    for (const row of (rows || [])) {
        const pubkey = String(row && (row.pubkey || row.signing_pubkey) || '').toLowerCase();
        if (!weighted && seen.has(pubkey)) continue;
        seen.add(pubkey);
        validators.push({
            pubkey,
            source: String(row.source != null ? row.source : ''),
            weight: String(row.weight != null ? row.weight : row.amount)
        });
    }
    if (rows && rows.truncated === true) validators.truncated = true;
    return validators;
}

async function validatorsFromDb(db, snapshotBlock) {
    if (!db || typeof db.findCapabilitySnapshotsBySnapshotBlock !== 'function') return [];
    return db.findCapabilitySnapshotsBySnapshotBlock(snapshotBlock, 'cross_chain');
}

async function resolveValidators(table, row, context, weighted) {
    const engine = engineFor(table, context);
    let rows;
    if (context && typeof context.resolveCapabilityValidators === 'function') {
        rows = await context.resolveCapabilityValidators('cross_chain', Number(row.snapshot_block), row.network);
    } else if (engine && typeof engine.resolveCapabilityValidators === 'function' &&
               engine !== FALLBACK_ENGINES[table]) {
        rows = await engine.resolveCapabilityValidators('cross_chain', Number(row.snapshot_block), row.network);
    } else {
        const hub = hubFromContext(context);
        const db = (context && context.db) ||
            (context && typeof context.findCapabilitySnapshotsBySnapshotBlock === 'function' && context) ||
            (hub && hub.db) || null;
        rows = await validatorsFromDb(db, Number(row.snapshot_block));
    }
    return normalizeValidators(rows, weighted);
}

function collectValidSigners(validators, signatures, canonical) {
    const allowed = new Set(validators.map(validator => validator.pubkey));
    const verified = boundedMemberSignatures(signatures, allowed, canonical, { requireHexShape: true });
    return verified && verified.map(entry => entry.pubkey);
}

function canonicalFor(table, row, context) {
    const engine = engineFor(table, context);
    return engine.canonicalMatch(row, row.finalizing_view != null ? row.finalizing_view : 0);
}

// Every served field a table's canonical reads. The canonicals String() or join these,
// so an array-wrapped value signs the same bytes as its scalar while the row writer
// stores it as JSON; a served row may carry only scalars (or null) in these fields.
const COMMON_SCALAR_FIELDS = ['status', 'snapshot_block', 'network', 'effective_time', 'finalizing_view'];
const DEX_LEG_FIELDS = ['chain', 'action_index', 'tick', 'amount', 'ownership', 'payout_addr',
    'kind', 'filled_before', 'payout_legs'];
const CANONICAL_SCALAR_FIELDS = Object.freeze({
    cross_chain_matches: ['match_id'].concat(DEX_LEG_FIELDS.map(field => 'a_' + field),
        DEX_LEG_FIELDS.map(field => 'b_' + field)),
    cross_chain_calls: ['phase', 'call_id', 'source_chain', 'source_action_index',
        'source_contract_index', 'target_chain', 'target_contract_index', 'method', 'params_json',
        'gas_limit', 'cross_hops', 'result_status', 'return_payload_b64'],
    bridge_transfers: ['transfer_id', 'tick', 'decimals', 'src_chain', 'src_action_index',
        'src_address', 'dest_chain', 'dest_address', 'amount'],
    policy_snapshots: ['snapshot_id', 'origin_chain', 'tick', 'policy_seq', 'origin_block', 'policy_hash'],
    list_snapshots: ['snapshot_id', 'home_chain', 'home_list_index', 'list_type', 'seq', 'kind',
        'origin_block', 'members_hash', 'meta_hash']
});

function canonicalFieldsScalar(table, row) {
    const fields = COMMON_SCALAR_FIELDS.concat(CANONICAL_SCALAR_FIELDS[table] || []);
    return fields.every(field => row[field] === null || typeof row[field] !== 'object');
}

async function verifyFinalizedRow(table, row, context) {
    if (!row || !canonicalFieldsScalar(table, row)) return false;
    if (String(row.status) !== 'finalized') return false;
    try {
        const snapshotBlock = Number(row.snapshot_block);
        if (!Number.isSafeInteger(snapshotBlock) || snapshotBlock < 0) return false;
        const weighted = swq.isStakeWeightedQuorumActive(snapshotBlock, row.network);
        let validators;
        try {
            validators = await resolveValidators(table, row, context, weighted);
        } catch (error) {
            return validatorLookupFailure(snapshotBlock, error);
        }
        if (validators.length === 0 || validators.truncated === true) return false;
        const signatures = parseSignatures(row.validator_signatures);
        const canonical = canonicalFor(table, row, context);
        const valid = collectValidSigners(validators, signatures, canonical);
        if(valid === null) return false;
        return weighted
            ? swq.meetsStakeThreshold(validators, valid)
            : valid.length >= bftQuorumOrSingle(validators.length, 1);
    } catch (error) {
        return refusal(error && error.message ? error.message : String(error));
    }
}

function registerCrossChainCatchupVerifiers(registerCatchupVerifier) {
    registerCatchupVerifier('cross_chain_matches', createVerifier('cross_chain_matches'));
    registerCatchupVerifier('cross_chain_calls', createVerifier('cross_chain_calls'));
    registerCatchupVerifier('bridge_transfers', createVerifier('bridge_transfers'));
    registerCatchupVerifier('policy_snapshots', createVerifier('policy_snapshots'));
    registerCatchupVerifier('list_snapshots', createVerifier('list_snapshots'));
}

function createVerifier(table) {
    return function verifyCatchupRow(row, context) {
        return verifyFinalizedRow(table, row, context || this);
    };
}

module.exports = {
    registerCrossChainCatchupVerifiers,
    verifyFinalizedRow
};
