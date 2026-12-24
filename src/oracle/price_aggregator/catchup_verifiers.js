'use strict';

// Copyright © 2025-2026 Dankest, LLC
// SPDX-License-Identifier: AGPL-3.0-or-later

const hubConfig = require('../../config.js');
const roundIngest = require('./round_ingest.js');
const { validateOraclePriceIdentity, validateOraclePriceValue,
        validateOraclePriceWireFields, effectiveAtFor } = require('./single_validation.js');
const { registerCatchupVerifier } = require('../../peers/hub_db/catchup_verifiers.js');
const { catchupHub } = require('../../peers/hub_db/catchup_context.js');
const { isProducerRoundRow, groupKey, groupAgrees, sameValue } = require('../../peers/hub_db/price_round_groups.js');
const { producerProofReason } = require('./producer_proof.js');
const admissionHeight = require('../../lib/admission_height.js');
const { SOURCE_CHAINS } = require('./source_chains.js');
const MAX_CATCHUP_PRICE_SIGNATURES = require('../../coins/BTC.js').VALIDATOR_QUERY_LIMIT * 2;

// The columns each catch-up writer binds from the wire row. A writer binds the value unchanged and
// the db layer stores an object as JSON text, so an array-wrapped field that String() matches to
// the verified value would store bytes the verification never saw.
const PRICE_SNAPSHOT_COLUMNS = Object.freeze(['round_number', 'coin_pair', 'price', 'reference_block',
    'reference_chain', 'block_timestamp', 'validator_count', 'consensus_round', 'consensus_proof',
    'source_chain', 'source_action_index', 'push_generation', 'batch_block_time',
    'admit_block_btc', 'admit_block_ltc', 'admit_block_doge']);
const ORACLE_PRICE_COLUMNS = Object.freeze(['source_address', 'source_chain', 'coin', 'tick', 'fiat',
    'value', 'fee', 'memo', 'block_time', 'effective_at', 'action_index', 'push_generation', 'admit_block']);

function refuse(reason) {
    return { ok: false, reason };
}

function objectColumn(row, columns) {
    return columns.find(column => row[column] !== null && typeof row[column] === 'object');
}

function parseProof(raw) {
    if (typeof raw !== 'string') return null;
    try { return JSON.parse(raw); }
    catch (e) { return null; }
}

function priceProofBound(signatures) {
    return Array.isArray(signatures) && signatures.length <= MAX_CATCHUP_PRICE_SIGNATURES
        ? null : 'price signature list exceeds validator bound';
}

function aggregatorFrom(context) {
    if (context && context.priceAggregator) return context.priceAggregator;
    const hub = catchupHub(context);
    return hub && hub.priceAggregator;
}

// Routes the round's price snapshot read through the walk reader so a round costs at most one indexer read.
function readerBoundAggregator(aggregator, context) {
    const read = context && context.readCapabilitySnapshot;
    if (typeof read !== 'function') return aggregator;
    const capabilitySnapshot = {
        getSnapshot: (capability, block) => read('getSnapshot', capability, block),
        getWeightSnapshot: (capability, block) => read('getWeightSnapshot', capability, block)
    };
    const hub = Object.create(aggregator.hub, { capabilitySnapshot: { value: capabilitySnapshot } });
    return Object.create(aggregator, { hub: { value: hub } });
}

function producerRoundData(group, proof) {
    const first = group[0];
    return {
        round: Number(first.round_number),
        timestamp: first.block_timestamp,
        block_index: first.reference_block,
        btc_block_height: first.reference_block,
        pairs: group.map(member => ({ pair: member.coin_pair, price: member.price })),
        admit_blocks: admissionHeight.rowAdmitBlocks(first),
        sigs: proof
    };
}

async function verifyProducerRound(row, context, proof) {
    const aggregator = aggregatorFrom(context);
    if (!aggregator) return refuse('complete signed round unavailable');
    const supplied = context && context.priceRoundRows;
    const group = Array.isArray(supplied) && supplied.length > 0 ? supplied : [row];
    if (!group.includes(row)) {
        return refuse('row is not part of its price round group');
    }
    if (!groupAgrees(group[0], group) || groupKey(group[0]) !== groupKey(row)) {
        return refuse('price round rows disagree on the signed round');
    }
    const boundReason = priceProofBound(proof);
    if (boundReason) return refuse(boundReason);
    let roundData;
    try { roundData = producerRoundData(group, proof); }
    catch (e) { return refuse('admission map unusable: ' + e.message); }
    const bound = readerBoundAggregator(aggregator, context);
    const verified = await roundIngest.verifyValidatedRound.call(bound, 'BTC', roundData, false);
    if (!verified.accepted) return refuse(verified.reason);
    const proofReason = producerProofReason(row, proof, verified);
    return proofReason ? refuse(proofReason) : { ok: true };
}

// Only finalized producer rounds are mirrored. Skipped and disputed rows are local state. Pushed and
// batch rows are signed over material the stored row does not keep, so this hub receives them through
// its own chain ingest and the indexer push queue. The walk passes every non-mirrored form without
// counting it as a refusal.
async function verifyPriceSnapshot(row, context) {
    if (!row || typeof row !== 'object' || row.status !== 'finalized') {
        const local = row && (row.status === 'skipped' || row.status === 'disputed');
        return local ? { ok: false, reason: 'price snapshot is not finalized', notMirrored: true }
            : refuse('price snapshot is not finalized');
    }
    const wrapped = objectColumn(row, PRICE_SNAPSHOT_COLUMNS);
    if (wrapped) return refuse('price snapshot ' + wrapped + ' is not a scalar');
    const proof = parseProof(row.consensus_proof);
    if (Array.isArray(proof) && isProducerRoundRow(row)) return verifyProducerRound(row, context, proof);
    if (Array.isArray(proof) || (proof && proof.batch && Array.isArray(proof.sigs))) {
        return { ok: false, reason: 'pushed or batch price round is not mirrored by catch-up', notMirrored: true };
    }
    return refuse('invalid consensus_proof');
}

function oracleRowData(row) {
    return {
        source_address: row.source_address,
        coin: row.coin,
        tick: row.tick,
        fiat: row.fiat,
        value: row.value,
        fee: row.fee,
        memo: row.memo,
        block_time: row.block_time,
        action_index: row.action_index,
        push_generation: row.push_generation
    };
}

function oracleNetwork(context) {
    if (context && context.hub && context.hub.network) return context.hub.network;
    if (context && context.network) return context.network;
    return hubConfig.HUB_NETWORK;
}

async function verifyOraclePrice(row, context) {
    if (!context || typeof context.peer !== 'string' || !context.peer ||
        context.authenticated !== true || context.signerSetPeer !== true) {
        return refuse('oracle price did not arrive from an authenticated signer-set peer');
    }
    if (!row || typeof row !== 'object' || !SOURCE_CHAINS.has(row.source_chain)) {
        return refuse('invalid source_chain');
    }
    const wrapped = objectColumn(row, ORACLE_PRICE_COLUMNS);
    if (wrapped) return refuse('oracle price ' + wrapped + ' is not a scalar');
    const priceData = oracleRowData(row);
    if (!priceData.source_address || !priceData.coin || !priceData.tick || !priceData.fiat || !priceData.value) {
        return refuse('invalid priceData');
    }
    let reason = validateOraclePriceIdentity(priceData);
    if (!reason) reason = validateOraclePriceValue(priceData, oracleNetwork(context), row.source_chain);
    if (reason) return refuse(reason);
    const wire = validateOraclePriceWireFields(priceData);
    if (wire.reason) return refuse(wire.reason);
    if (!sameValue(row.effective_at, effectiveAtFor(parseInt(priceData.block_time, 10)))) {
        return refuse('invalid effective_at');
    }
    if (row.admit_block != null && (!/^[0-9]+$/.test(String(row.admit_block)) ||
        !Number.isSafeInteger(Number(row.admit_block)))) return refuse('invalid admit_block');
    const db = context.db;
    if (!db || typeof db.getPriceIngestWatermark !== 'function') return refuse('generation guard unavailable');
    const network = String(oracleNetwork(context) || '').trim().toLowerCase();
    const watermark = await db.getPriceIngestWatermark(row.source_chain, network);
    if (watermark && wire.pushGeneration <= Number(watermark.retraction_generation) &&
        wire.actionIndex >= Number(watermark.from_action_index)) return refuse('stale (retracted generation)');
    return { ok: true };
}

registerCatchupVerifier('price_snapshots', verifyPriceSnapshot);
registerCatchupVerifier('oracle_prices', verifyOraclePrice);

module.exports = { verifyPriceSnapshot, verifyOraclePrice };
