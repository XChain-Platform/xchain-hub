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
 **********************************************************************
 *
 * Honest archive and checkpoint indexer responses for the anchor mesh.
 *
 ********************************************************************/

const { CP_ROW, parseV7Sections } = require('../anchor_mesh_db.js');

function archiveAnchor(bus, params){
    const row = bus.archiveHeads.find(head =>
        head.checkpoint_chain === String(params.chain) &&
        head.checkpoint_network === String(params.network) &&
        Number(head.block_index) === Number(params.block_index) &&
        Number(head.checkpoint_seq) === Number(params.checkpoint_seq) &&
        head.batch_crc32 === String(params.batch_crc32).toLowerCase() &&
        Number(head.match_count) === Number(params.match_count));
    if(!row) return { exists: false };
    return Object.assign({}, row, {
        chunks_complete: row.chunks_present.size >= Number(row.total_chunks)
    });
}

function checkpointAnchor(self, db, bus, params){
    if(!params.txid){
        const mined = bus.onchain.some(a => a.chain === String(params.chain) &&
            a.network === String(params.network) &&
            Number(a.block_index) === Number(params.block_index));
        if(!mined) return { exists: false, checkpoint_anchored: false, confirmations: 0 };
    }
    const row = db.checkpoints.find(c => c.chain === params.chain &&
        c.network === params.network && Number(c.block_index) === Number(params.block_index));
    if(!row) return { exists: false, checkpoint_anchored: false, confirmations: 0 };
    return {
        exists: true, checkpoint_anchored: true, status: 'valid',
        version: params.version != null ? Number(params.version)
            : (params.txid != null && bus.anchorVersions.has(String(params.txid))
                ? Number(bus.anchorVersions.get(String(params.txid))) : 0),
        txid: params.txid || 'onchain-txid',
        confirmations: self.pub.dogeConfirmations,
        block_hash: row.block_hash, ledger_hash: row.ledger_hash,
        actions_hash: row.actions_hash, contract_hash: row.contract_hash,
        state_root: row.state_root || null, block_merkle_root: row.block_merkle_root || null
    };
}

function honestAnchorOracle(self, db, bus){
    return async (_coin, method, params) => {
        if(method === 'getarchiveanchor') return archiveAnchor(bus, params);
        if(method === 'getanchoraction') return checkpointAnchor(self, db, bus, params);
        return null;
    };
}

function recordArchivePayload(self, bus, fields){
    if(fields[1] === '1'){
        bus.archiveHeads.push({
            exists: true, status: 'valid', version: 1,
            txid: 'txid' + self.published.length,
            checkpoint_chain: fields[2], checkpoint_network: fields[3],
            block_index: Number(fields[4]), checkpoint_seq: Number(fields[9]),
            match_batch_seq: Number(fields[11]), match_count: Number(fields[12]),
            batch_crc32: String(fields[13]).toLowerCase(), total_chunks: Number(fields[14]),
            confirmations: self.pub.dogeConfirmations, chunks_present: new Set([0])
        });
    }
    if(fields[1] === '2'){
        const row = bus.archiveHeads.find(head => head.match_batch_seq === Number(fields[2]));
        if(row) row.chunks_present.add(Number(fields[3]));
    }
}

function miningBroadcastHook(self, bus){
    return async (payload) => {
        self.published.push(payload);
        const fields = String(payload).split('|');
        if(fields[0] === 'ANCHOR' && fields[1] === '0'){
            for(const section of parseV7Sections(payload))
                bus.onchain.push({ chain: section.chain, network: fields[2], block_index: section.block_index });
        }
        if(fields[0] === 'ANCHOR' && fields[1] !== '2')
            bus.anchorVersions.set('txid' + self.published.length, Number(fields[1]));
        if(fields[0] === 'ANCHOR') recordArchivePayload(self, bus, fields);
        return { txid: 'txid' + self.published.length };
    };
}

function observeV1Archive(node, bus, batchSeq, leader, txid, matchCount = 1){
    const key = {
        cp: Object.assign({}, CP_ROW, { network: bus.network }),
        batchCrc32: '1234abcd', matchCount, totalChunks: 1
    };
    node.pub.recordObservedArchiveLeader(batchSeq, leader.pubkey, key.cp);
    node.pub.recordObservedV1ArchiveKey(batchSeq, leader.pubkey, key);
    bus.anchorVersions.set(txid, 1);
    bus.archiveHeads.push({
        exists: true, status: 'valid', version: 1, txid,
        checkpoint_chain: key.cp.chain, checkpoint_network: key.cp.network,
        block_index: Number(key.cp.block_index), checkpoint_seq: Number(key.cp.checkpoint_seq),
        match_batch_seq: batchSeq, match_count: matchCount,
        batch_crc32: key.batchCrc32, total_chunks: key.totalChunks,
        confirmations: node.pub.dogeConfirmations, chunks_present: new Set([0])
    });
}

module.exports = { honestAnchorOracle, miningBroadcastHook, observeV1Archive };
