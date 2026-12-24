/*********************************************************************
 * Copyright © 2025-2026 Dankest, LLC
 * SPDX-License-Identifier: AGPL-3.0-or-later
 * XChain Hub - archive row backfill selection
 ********************************************************************/

'use strict';

const nodeUtil = require('node:util');
const { getLogger } = require('../../../../observability');
const logger = getLogger();

function rewardStampShapeOk(reward){
    if(!reward || typeof reward.round_number !== 'number' ||
       !Number.isSafeInteger(reward.round_number) || reward.round_number < 0) return false;
    return reward.round_qualifier === undefined || reward.round_qualifier === null ||
        (typeof reward.round_qualifier === 'number' &&
         Number.isSafeInteger(reward.round_qualifier) && reward.round_qualifier >= 0);
}

async function broadcastMatchStamps(ctx, matchIds, txid){
    if(txid && matchIds.length && ctx.hub && ctx.hub.hubDbBroadcaster){
        try {
            const ids = matchIds.map(match => match.match_id);
            const rows = await ctx.db.findLiveCrossChainMatchesByMatchIds(ids);
            for(const row of rows)
                ctx.hub.hubDbBroadcaster.broadcastMatchAnchorStamp(row.match_id, row.anchor_txid);
        } catch(error){
            logger.warn(nodeUtil.format('StateAnchorPublisher: anchor-stamp re-broadcast failed (mirrors converge on next bootstrap):', error.message));
        }
    }
}

async function backfillSqlBatch(ctx, batchSeq, matchIds, txid, ids){
    const sqlBacked = !Array.isArray(ctx.db.matches) && !Array.isArray(ctx.db.checkpoints);
    if(!sqlBacked || !ctx.db.pool || typeof ctx.db.pool.getConnection !== 'function' ||
       typeof ctx.db.updateAnchorRootBatchRows !== 'function' ||
       typeof ctx.db.getAnchorRootBulkColumnTypes !== 'function' ||
       typeof ctx.db.doQuery !== 'function' || typeof ctx.db.withTransaction !== 'function') return false;
    const rewards = ids.rewards.filter(rewardStampShapeOk).map(reward => ({
        reward_type: String(reward.reward_type), round_number: reward.round_number,
        validator_pubkey: String(reward.validator_pubkey).toLowerCase(),
        round_qualifier: reward.round_qualifier == null ? null : reward.round_qualifier,
        has_qualifier: reward.round_qualifier == null ? 0 : 1
    }));
    const columnTypes = await ctx.db.getAnchorRootBulkColumnTypes();
    await ctx.db.withTransaction(conn => ctx.db.updateAnchorRootBatchRows(batchSeq, txid, {
        matches: matchIds || [], calls: ids.calls, rewards,
        bridges: ids.bridges, policies: ids.policies,
        checkpoints: ids.checkpoints, prices: ids.prices,
        tombstones: ids.tombstones, lists: ids.lists
    }, conn, columnTypes));
    if(txid && (matchIds || []).length) await broadcastMatchStamps(ctx, matchIds, txid);
    return true;
}

module.exports = { backfillSqlBatch, broadcastMatchStamps };

