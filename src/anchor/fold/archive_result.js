/*********************************************************************
 * Copyright © 2025-2026 Dankest, LLC
 * SPDX-License-Identifier: AGPL-3.0-or-later
 * XChain Hub - folded archive result shape
 ********************************************************************/

'use strict';

const crypto = require('crypto');
const swq = require('../../consensus/stake_weighted_quorum.js');
const { resolveQuorumNetwork } = require('../quorum_network.js');
const { listIdsOf } = require('../publisher/archive/list/list_rows_select.js');

function foldArchiveResult(ctx, cp, batchSeq, archive, wire, splitter, wrapperSectionIndex,
                           signatures, canonical, signingSet, rows, rewardRows){
    return {
        cp, batchSeq, count: archive.count, crc: wire.crc, b64: wire.b64, chunks: wire.chunks,
        ...(wire.body_sha256 != null ? { body_sha256: wire.body_sha256 } : {}),
        headChars: splitter.headChars,
        wrapperSectionIndex, signatures, canonical, validators: signingSet,
        weighted: swq.isStakeWeightedQuorumActive(Number(cp.snapshot_block),
                                                   resolveQuorumNetwork(cp, ctx.network)),
        matchIds: rows.matches.map(m => ({ match_id: m.match_id, status: m.status })),
        callIds: rows.calls.map(c => ({ call_id: c.call_id, phase: c.phase, status: c.status })),
        rewardIds: rewardRows.map(({row}) => ({
            reward_type: String(row.reward_type), round_number: Number(row.round_number),
            validator_pubkey: String(row.validator_pubkey).toLowerCase(),
            round_qualifier: Number(row.round_qualifier || 0)
        })),
        bridgeIds: rows.bridges.map(r => ({ transfer_id: String(r.transfer_id), status: String(r.status) })),
        policyIds: rows.policies.map(r => ({ snapshot_id: String(r.snapshot_id) })),
        listIds: listIdsOf(rows.lists),
        checkpointIds: rows.checkpoints.map(r => ({
            chain: String(r.chain), network: String(r.network), checkpoint_seq: Number(r.checkpoint_seq)
        })),
        priceIds: rows.prices.map(r => ({
            round_number: Number(r.round_number), coin_pair: String(r.coin_pair),
            status: String(r.status), batch_block_time: Number(r.batch_block_time), reference_block: Number(r.reference_block), source_action_index: r.source_action_index == null ? null : Number(r.source_action_index),
            proof_sha: crypto.createHash('sha256').update(String(r.consensus_proof)).digest('hex')
        })),
        tombstoneIds: rows.tombstones.map(r => ({
            round_number: Number(r.round_number), coin_pair: String(r.coin_pair)
        }))
    };
}

module.exports = { foldArchiveResult };
