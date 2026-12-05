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
 *********************************************************************/

'use strict';

const {
    CANONICAL_REORG_BUFFER,
} = require('../../consensus/snapshot_reorg_buffer.js');
const {
    snapshotCheckpointBlock,
    snapshotCheckpointCanonical,
} = require('../../consensus/snapshot_checkpoint/canonical.js');
const { getLogger } = require('../../observability');
const {
    SNAPSHOT_LEADER_SKIP,
    snapshotLeaderDecision,
} = require('./leader.js');
const { pickDueSnapshot } = require('./due.js');
const { snapshotCheckpointFromBlockHashes } = require('./payload.js');
const snapshotStats = require('./stats.js');

const logger = getLogger();
const DUE_LIMIT = 10;

function snapshotBlocks(rows) {
    if (!Array.isArray(rows)) return [];
    return rows.map(row => row && typeof row === 'object' ? row.snapshot_block : row);
}

// One due snapshot: true only when this hub alone stored a new checkpoint for it.
async function checkpointNextDue(engine) {
    const roundInFlight = engine.snapshotRounds.size > 0;
    const rows = await engine.db.listUncheckpointedSnapshotBlocks(
        engine.network, engine.gateHeight(), CANONICAL_REORG_BUFFER, DUE_LIMIT);
    const heights = await engine.btcHeights() || {};
    const due = pickDueSnapshot(snapshotBlocks(rows), {
        inFlight: roundInFlight,
        gateActive: block => engine.gateActive(block),
        blockOf: block => snapshotCheckpointBlock(block, engine.network),
        committedHeight: heights.committedHeight,
        chainHeight: heights.chainHeight,
        confirmations: engine.confirmations,
    });
    if (!due) {
        if (!roundInFlight) snapshotStats.recordDue(engine, null, null);
        return false;
    }

    const validators = await engine.resolveValidators(due.snapshot_block);
    const myPubkey = engine.localPubkey();
    const overdue = Number(heights.chainHeight) - due.block_index - engine.confirmations;
    snapshotStats.recordDue(engine, due, overdue);
    const decision = snapshotLeaderDecision(
        due.block_index, validators, myPubkey, overdue);
    if (!decision.leads) {
        engine.declineLeadership(due, decision);
        return false;
    }
    const rank = decision.rank;
    if (rank > 0) {
        logger.info('SnapshotCheckpointEngine: leading BTC/' + engine.network + '/' +
            due.block_index + ' as fallback ' + rank + ', ' + overdue + ' blocks past due');
    }

    const block = await engine.indexerCall('getblockhashes', {
        block_index: due.block_index,
    });
    const cp = snapshotCheckpointFromBlockHashes(
        engine.network, block, due.block_index);
    if (!cp) {
        logger.warn('SnapshotCheckpointEngine: refusing rootless or malformed BTC block ' +
            due.block_index);
        return false;
    }
    if (!await engine.claimPayload(cp)) return false;

    const signature = {
        pubkey: myPubkey,
        sig: engine.identity.sign(snapshotCheckpointCanonical(cp)),
    };
    if (validators.length === 1) return engine.persistSoleCheckpoint(cp, signature);
    await engine.leadRound(cp, validators, due.snapshot_block, signature);
    return false;
}

// Record why this hub does not lead a due snapshot and re-arm the wait when it must.
function declineLeadership(engine, due, decision) {
    const { reason, rank, waitBlocks } = decision;
    engine.noteSkip(reason, {
        snapshotBlock: due.snapshot_block, blockIndex: due.block_index, rank, waitBlocks,
    });
    if (reason === SNAPSHOT_LEADER_SKIP.FALLBACK_WAIT ||
        reason === SNAPSHOT_LEADER_SKIP.MISSING_DEPTH) engine.scheduleFallbackTick();
}

module.exports = {
    DUE_LIMIT,
    checkpointNextDue,
    declineLeadership,
};
