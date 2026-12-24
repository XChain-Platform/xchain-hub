'use strict';

// Copyright (c) 2025-2026 Dankest, LLC
// SPDX-License-Identifier: AGPL-3.0-or-later

const crypto = require('crypto');
const ark = require('../../../anchor_reward_key.js');

function rootBackfillIds(body) {
    const rows = kind => Array.isArray(body[kind]) ? body[kind] : [];
    return {
        matchIds: rows('matches').map(row => ({ match_id: row.match_id, status: row.status })),
        callIds: rows('calls').map(row => ({ call_id: row.call_id, phase: row.phase, status: row.status })),
        rewardIds: rows('rewards').map(row => ({
            reward_type: String(row.reward_type), round_number: Number(row.round_number),
            validator_pubkey: String(row.validator_pubkey).toLowerCase(),
            round_qualifier: ark.rewardRoundQualifier(row.reward_type, row.block_index)
        })),
        bridgeIds: rows('bridge_transfers').map(row => ({
            transfer_id: String(row.transfer_id), status: String(row.status)
        })),
        policyIds: rows('policy_snapshots').map(row => ({ snapshot_id: String(row.snapshot_id) })),
        listIds: rows('list_snapshots').map(row => ({ snapshot_id: String(row.snapshot_id) })),
        checkpointIds: rows('state_checkpoints').map(row => ({
            chain: String(row.chain), network: String(row.network),
            checkpoint_seq: Number(row.checkpoint_seq)
        })),
        priceIds: rows('price_snapshots').map(row => ({
            round_number: Number(row.round_number), coin_pair: String(row.coin_pair),
            status: String(row.status), batch_block_time: Number(row.batch_block_time),
            reference_block: Number(row.reference_block),
            source_action_index: row.source_action_index == null ? null : Number(row.source_action_index),
            proof_sha: crypto.createHash('sha256').update(String(row.consensus_proof)).digest('hex')
        })),
        tombstoneIds: rows('price_tombstones').map(row => ({
            round_number: Number(row.round_number), coin_pair: String(row.coin_pair)
        }))
    };
}

module.exports = { rootBackfillIds };
