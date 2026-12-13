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
// Most not_validator snapshots one call passes before it hands the rest to the next tick,
// so a long backlog from before this key joined the rotation is walked in bounded steps.
const DUE_PASS_LIMIT = 50;

function snapshotBlocks(rows) {
    if (!Array.isArray(rows)) return [];
    return rows.map(row => row && typeof row === 'object' ? row.snapshot_block : row);
}

// Where the uncheckpointed scan starts: the activation gate, or above the snapshots this
// hub already passed as not_validator. Only a live round writes a checkpoint row, so a
// hub whose key joined the rotation after the gate would otherwise rescan the same oldest
// ten snapshots, none of which it may lead, and never reach its own slots.
function dueScanFloor(engine) {
    const gate = engine.gateHeight();
    const floor = engine.dueScanFloor;
    // A floor passed on another BTC chain is void: a regtest re-genesis purges every row
    // and restarts low under a new chain id while this process keeps running.
    if (engine.dueScanFloorChainId !== (engine.btcChainId || null)) return gate;
    return Number.isSafeInteger(floor) && floor > gate ? floor : gate;
}

// A checkpoint invalidated below the floor is due again, so the scan must see it.
function lowerDueScanFloor(engine, snapshotBlock) {
    if (Number.isSafeInteger(engine.dueScanFloor) && Number.isSafeInteger(snapshotBlock) &&
        snapshotBlock < engine.dueScanFloor) engine.dueScanFloor = snapshotBlock;
}

function notePassed(engine, passed) {
    if (passed.length === 0) return;
    for (let i = 0; i < passed.length; i++)
        snapshotStats.recordSkip(engine, SNAPSHOT_LEADER_SKIP.NOT_VALIDATOR);
    logger.info('SnapshotCheckpointEngine: passed ' + passed.length + ' BTC/' + engine.network +
        ' snapshot' + (passed.length === 1 ? '' : 's') + ' ' + passed[0] +
        (passed.length === 1 ? '' : '..' + passed[passed.length - 1]) +
        ': not_validator');
}

// The oldest due snapshot this hub is in the rotation for, with its leader decision, or
// null when nothing is due or the pass limit was hit. Snapshots whose rotation does not
// hold this key are stepped past; any other decline stops the scan as before.
async function nextDueDecision(engine, roundInFlight) {
    const myPubkey = engine.localPubkey();
    const passed = [];
    let heights = null;
    for (;;) {
        const floor = dueScanFloor(engine);
        // The id the rows below are read under; a pass is tagged with it, not with an id
        // learned while the scan awaited, so an old-chain pass never outlives a re-genesis.
        const floorChainId = engine.btcChainId || null;
        const rows = await engine.db.listUncheckpointedSnapshotBlocks(
            engine.network, floor, CANONICAL_REORG_BUFFER, DUE_LIMIT);
        if (heights === null) heights = await engine.btcHeights() || {};
        const due = pickDueSnapshot(snapshotBlocks(rows), {
            inFlight: roundInFlight,
            gateActive: block => engine.gateActive(block),
            blockOf: block => snapshotCheckpointBlock(block, engine.network),
            committedHeight: heights.committedHeight,
            chainHeight: heights.chainHeight,
            confirmations: engine.confirmations,
        });
        if (!due) {
            notePassed(engine, passed);
            if (!roundInFlight) snapshotStats.recordDue(engine, null, null);
            return null;
        }
        const validators = await engine.resolveValidators(due.snapshot_block);
        const overdue = Number(heights.chainHeight) - due.block_index - engine.confirmations;
        const decision = snapshotLeaderDecision(due.block_index, validators, myPubkey, overdue);
        // Pass only a snapshot at or above the floor, so every pass moves the scan forward.
        if (decision.reason !== SNAPSHOT_LEADER_SKIP.NOT_VALIDATOR || due.snapshot_block < floor) {
            notePassed(engine, passed);
            snapshotStats.recordDue(engine, due, overdue);
            return { due, validators, overdue, decision, myPubkey };
        }
        passed.push(due.snapshot_block);
        engine.dueScanFloor = due.snapshot_block + 1;
        engine.dueScanFloorChainId = floorChainId;
        if (passed.length >= DUE_PASS_LIMIT) {
            notePassed(engine, passed);
            snapshotStats.recordDue(engine, due, overdue);
            if (engine.ticking) engine.requestTick();
            else engine.scheduleFallbackTick();
            return null;
        }
    }
}

// One due snapshot: true only when this hub alone stored a new checkpoint for it.
async function checkpointNextDue(engine) {
    const next = await nextDueDecision(engine, engine.snapshotRounds.size > 0);
    if (!next) return false;
    const { due, validators, overdue, decision, myPubkey } = next;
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
    DUE_PASS_LIMIT,
    checkpointNextDue,
    declineLeadership,
    dueScanFloor,
    lowerDueScanFloor,
};
