/*********************************************************************
 *
 * Copyright © 2025-2026 Dankest, LLC
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * XChain Hub - observed row-root archive identities
 *
 ********************************************************************/

'use strict';

module.exports = {
    recordObservedRootArchiveKey(batchSeq, pubkey, signed){
        if(!Number.isFinite(batchSeq) || !pubkey || !signed || !signed.cp ||
           !/^[0-9a-f]{64}$/.test(String(signed.rowRoot || '').toLowerCase())) return;
        if(!this._observedRootArchiveKeys) this._observedRootArchiveKeys = new Map();
        let byProposer = this._observedRootArchiveKeys.get(batchSeq);
        if(!byProposer){
            byProposer = new Map();
            this._observedRootArchiveKeys.set(batchSeq, byProposer);
        }
        byProposer.set(String(pubkey).toLowerCase(), {
            cp: {
                chain: String(signed.cp.chain), network: String(signed.cp.network),
                block_index: Number(signed.cp.block_index),
                checkpoint_seq: Number(signed.cp.checkpoint_seq)
            },
            row_root: String(signed.rowRoot).toLowerCase(),
            row_count: Number(signed.rowCount), match_count: Number(signed.matchCount)
        });
        while(this._observedRootArchiveKeys.size > this._observedArchiveLeadersCap){
            const oldest = Math.min(...this._observedRootArchiveKeys.keys());
            this._observedRootArchiveKeys.delete(oldest);
        }
    },

    observedRootArchiveKey(batchSeq, pubkey){
        if(!this._observedRootArchiveKeys) return null;
        const byProposer = this._observedRootArchiveKeys.get(Number(batchSeq));
        return byProposer && byProposer.get(String(pubkey || '').toLowerCase()) || null;
    },

    // A root-form head confirmed on chain: the body this hub already holds becomes anchored
    // at the DOGE block the verification read, and a hub that never saw the body asks its
    // peers for it. The store accepts a peer body only when its count and root match the
    // signed values.
    async settleObservedRootArchive(d, sender){
        const key = this.observedRootArchiveKey(Number(d.batch_seq), sender);
        if(!key || !d.txid) return false;
        const network = String(key.cp.network);
        const dogeBlock = Number.isSafeInteger(key.doge_block) ? key.doge_block : null;
        const held = await this.db.getAnchorRootBatch(network, key.row_root);
        if(held && held.length){
            const moved = await this.db.updateAnchorRootBatchAnchored(network, key.row_root, String(d.txid), dogeBlock);
            if(moved && moved.changed && typeof this.broadcastAnchoredRootBatch === 'function')
                await this.broadcastAnchoredRootBatch(network, key.row_root, !!moved.anchored);
            return true;
        }
        return this.requestRootArchiveRows({
            network, row_root: key.row_root, author: String(sender).toLowerCase(),
            batch_seq: Number(d.batch_seq), row_count: key.row_count,
            match_count: key.match_count, anchor_txid: String(d.txid), doge_block: dogeBlock
        });
    },

    async verifyRootArchiveOnChain(d, key){
        const wrapper = await this.verifyArchiveIdentityOnChain(
            key.cp, String(d.txid), { version: 3 });
        if(wrapper !== 'verified') return wrapper;
        const indexer = this.indexers && this.indexers.DOGE;
        if(!indexer || !indexer.url) return 'no-indexer';
        let row;
        try {
            row = await this.indexerCall('DOGE', 'getarchiveanchorbyroot', {
                chain: key.cp.chain, network: key.cp.network,
                block_index: key.cp.block_index, checkpoint_seq: key.cp.checkpoint_seq,
                row_root: key.row_root, row_count: key.row_count, match_count: key.match_count
            });
        } catch(_error){ return 'unreachable'; }
        if(!row || !row.exists) return 'absent';
        if(/^invalid/i.test(String(row.status || ''))) return 'rejected:status';
        if(String(row.txid || '').toLowerCase() !== String(d.txid || '').toLowerCase())
            return 'rejected:txid';
        if(String(row.row_root || '').toLowerCase() !== key.row_root ||
           Number(row.row_count) !== key.row_count ||
           Number(row.match_count) !== key.match_count) return 'rejected:root-content';
        if(!(Number(row.confirmations) >= this.dogeConfirmations)) return 'shallow';
        // The block the anchor sits in, kept on the observed key for the settle that follows.
        const dogeBlock = row.block_index_doge == null ? NaN : Number(row.block_index_doge);
        if(Number.isSafeInteger(dogeBlock) && dogeBlock > 0) key.doge_block = dogeBlock;
        return 'verified';
    }
};
