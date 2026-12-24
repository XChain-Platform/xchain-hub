'use strict';

// Copyright © 2025-2026 Dankest, LLC
// SPDX-License-Identifier: AGPL-3.0-or-later

const DEFAULT_LIMIT = 1024 * 1024;
const ROOT_LIMIT = 256 * 1024;
const ENVELOPE_ALLOWANCE = 2048;

function frameLimit(ctx, type){
    const configured = ctx && ctx.peerManager && ctx.peerManager.config &&
        parseInt(ctx.peerManager.config.P2P_MAX_PAYLOAD, 10);
    const transport = Number.isSafeInteger(configured) && configured > 0
        ? configured : DEFAULT_LIMIT;
    return Math.min(transport, String(type).startsWith('XANCROOT_') || type === 'XANCROWS'
        ? ROOT_LIMIT : DEFAULT_LIMIT);
}

function dataFits(ctx, type, data, extraAllowance = 0){
    return Buffer.byteLength(JSON.stringify(data), 'utf8') + ENVELOPE_ALLOWANCE + extraAllowance <=
        frameLimit(ctx, type);
}

function legacyFinalizedData(round){
    return {
        batch_seq: Number(round.batchSeq), txid: 'f'.repeat(64),
        matches: round.matchIds || [], calls: round.callIds || [], rewards: round.rewardIds || [],
        bridges: round.bridgeIds || [], policies: round.policyIds || [], lists: round.listIds || [],
        checkpoints: round.checkpointIds || [], prices: round.priceIds || [],
        tombstones: round.tombstoneIds || [], snapshot_block: Number(round.cp.snapshot_block),
        sig_pubkey: 'f'.repeat(64), sig: 'f'.repeat(128)
    };
}

function legacyFinalizedFits(ctx, round){
    return dataFits(ctx, 'XANC_FINALIZED', legacyFinalizedData(round));
}

module.exports = { frameLimit, dataFits, legacyFinalizedFits };
