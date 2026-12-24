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
 **********************************************************************
 *
 * ANCHOR publisher - capability height bounds for archive rows
 *
 ********************************************************************/

'use strict';

const { ANCHOR_ROOT_MAX_ROWS } = require('../../constants.js');
const { SNAPSHOT_BLOCK_TOLERANCE } = require('../../../../cross_chain/bridge/constants.js');
const { CANONICAL_ANCHOR_ELECTION_TOLERANCE_BLOCKS } = require('../../../checkpoint_cadence.js');
const { archiveCapabilityWants } = require('../capability_wants.js');

// Row kinds whose verifier reads a capability set at the row's own snapshot_block.
const HEIGHT_KINDS = Object.freeze([
    ['matches', 'cross_chain'], ['calls', 'cross_chain'], ['bridge_transfers', 'cross_chain'],
    ['policy_snapshots', 'cross_chain'], ['list_snapshots', 'cross_chain'],
    ['state_checkpoints', 'oracle_publish']
]);

// Each row can oblige one capability-height read and a root body commits at most
// ANCHOR_ROOT_MAX_ROWS rows.
const ARCHIVE_MAX_CAPABILITY_HEIGHTS = ANCHOR_ROOT_MAX_ROWS;

const tipByArchive = new WeakMap();

// Count distinct (capability, height) reads with the same Number() coercion the read sites use.
function legacyArchiveCapabilityHeightCount(archive){
    const keys = new Set();
    for(const [kind, capability] of HEIGHT_KINDS)
        for(const row of (archive[kind] || []))
            keys.add(capability + '|' + Number(row && row.snapshot_block));
    return keys.size;
}

// Derive the bound from the same wants list used by the archive builder and verifier.
// A malformed row or throwing proof predicate is counted in the fail-closed direction.
function archiveCapabilityHeightCount(archive, isSignatureProofedPrice){
    const proofed = row => {
        if(typeof isSignatureProofedPrice !== 'function') return true;
        try { return isSignatureProofedPrice(row); }
        catch(_error){ return true; }
    };
    let wants;
    try { wants = archiveCapabilityWants(archive, null, proofed); }
    catch(_error){ return ARCHIVE_MAX_CAPABILITY_HEIGHTS + 1; }
    return new Set(wants.map(want => want.capability + '|' + Number(want.block))).size;
}

async function readOwnBtcTip(publisher){
    const hub = publisher && publisher.hub;
    if(!hub || typeof hub.resolveBtcLatestBlock !== 'function') return null;
    let tip;
    try { tip = await hub.resolveBtcLatestBlock(); }
    catch(_error){ return null; }
    tip = tip == null ? NaN : Number(tip);
    return Number.isFinite(tip) ? tip : null;
}

// Read the tip once per archive object, so a page of unheld rows costs one tip read.
function ownBtcTip(publisher, archive){
    if(!archive || typeof archive !== 'object') return readOwnBtcTip(publisher);
    if(!tipByArchive.has(archive)) tipByArchive.set(archive, readOwnBtcTip(publisher));
    return tipByArchive.get(archive);
}

// Allow the co-sign window an honest row may be stamped ahead of a co-signer, plus the
// election lag this hub may trail the leader by.
function unheldHeightCeiling(publisher, tip){
    const election = Number(publisher && publisher.electionToleranceBlocks);
    return tip + SNAPSHOT_BLOCK_TOLERANCE +
        (Number.isFinite(election) && election >= 0 ? election : CANONICAL_ANCHOR_ELECTION_TOLERANCE_BLOCKS);
}

// Return why an unheld row's height is above what any honest stamp can reach, or null.
// An unresolved tip skips the bound; no-BTC regtest stamps from a fixed override height.
async function unheldHeightRefusal(publisher, row, archive){
    const tip = await ownBtcTip(publisher, archive);
    if(tip === null) return null;
    const ceiling = unheldHeightCeiling(publisher, tip);
    const height = Number(row && row.snapshot_block);
    if(Number.isFinite(height) && height <= ceiling) return null;
    return 'has snapshot_block ' + String(row && row.snapshot_block) +
        ' above own tip ' + tip + ' plus tolerance (' + ceiling + ') with no held row';
}

module.exports = {
    ARCHIVE_MAX_CAPABILITY_HEIGHTS,
    archiveCapabilityHeightCount,
    legacyArchiveCapabilityHeightCount,
    unheldHeightCeiling,
    unheldHeightRefusal
};
