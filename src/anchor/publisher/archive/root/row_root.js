/*********************************************************************
 *
 * Copyright © 2025-2026 Dankest, LLC
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * XChain Hub - archive row-root commitment
 *
 ********************************************************************/

'use strict';

const gateRegistry = require('../../../../consensus/gate_registry.js');
const { ANCHOR_ROOT_MAX_ROWS } = require('../../constants.js');

const ROW_ROOT_GATE = 'anchor_row_root_activation.ANCHOR_ROW_ROOT_ACTIVATION';
const ROW_ROOT_REORG_CLEARANCE = 30;

function merkleHelpers(){
    return require('@dankest-llc/xchain-sdk/src/merkle.js');
}

function archiveRootCommitment(body, helpers){
    const merkle = helpers || merkleHelpers();
    const leaves = merkle.archiveRowLeaves(body);
    const rowCount = leaves.length;
    const matchCount = Array.isArray(body && body.matches) ? body.matches.length : 0;
    if(rowCount < 1 || rowCount > ANCHOR_ROOT_MAX_ROWS)
        throw new RangeError('archive row count outside ANCHOR_ROOT_MAX_ROWS');
    const root = merkle.fixedMerkleRoot(leaves);
    return {
        leaves,
        rowCount,
        matchCount,
        rowRoot: Buffer.isBuffer(root) ? root.toString('hex') : String(root).toLowerCase()
    };
}

function rowRootGateReady(network, snapshotBlock, dogeTip){
    const tip = Number(dogeTip);
    if(!Number.isFinite(tip) || !gateRegistry.has(ROW_ROOT_GATE)) return false;
    return gateRegistry.activeAt(ROW_ROOT_GATE, String(network || ''), 'BTC', Number(snapshotBlock), null) &&
        gateRegistry.activeAt(ROW_ROOT_GATE, String(network || ''), 'DOGE', tip - ROW_ROOT_REORG_CLEARANCE, null);
}

async function publisherRowRootGateReady(publisher, checkpoint){
    if(!publisher || !publisher.hub || typeof publisher.hub.resolveDogeLatestBlock !== 'function') return false;
    let tip;
    try { tip = await publisher.hub.resolveDogeLatestBlock(); }
    catch(_error){ return false; }
    return rowRootGateReady(checkpoint && checkpoint.network,
        checkpoint && checkpoint.snapshot_block, tip);
}

module.exports = {
    ROW_ROOT_GATE,
    ROW_ROOT_REORG_CLEARANCE,
    archiveRootCommitment,
    rowRootGateReady,
    publisherRowRootGateReady
};
