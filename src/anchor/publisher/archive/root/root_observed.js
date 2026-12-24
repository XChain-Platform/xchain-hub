/*********************************************************************
 *
 * Copyright © 2025-2026 Dankest, LLC
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * XChain Hub - observed row-root archive identities
 *
 ********************************************************************/

'use strict';

const ROOT = /^[0-9a-f]{64}$/;
const SETTLED_STATUSES = new Set(['signed', 'anchored']);
const ROOT_DISCOVERY_PAGE_LIMIT = 32;
const signedMethods = require('./root_observed_signed.js');
const discoveryMethods = require('./root_observed_discovery.js');

function finalizedCheckpoint(d){
    const cp = d && d.checkpoint;
    if(!cp || !cp.chain || String(cp.network || '') !== String(d.network || '')) return null;
    const blockIndex = Number(cp.block_index);
    const checkpointSeq = Number(cp.checkpoint_seq);
    const snapshotBlock = Number(cp.snapshot_block);
    if(!Number.isSafeInteger(blockIndex) || blockIndex < 0 ||
       !Number.isSafeInteger(checkpointSeq) || checkpointSeq < 0 ||
       !Number.isSafeInteger(snapshotBlock) || snapshotBlock < 0 ||
       snapshotBlock !== Number(d.snapshot_block)) return null;
    return {
        chain: String(cp.chain), network: String(cp.network), block_index: blockIndex,
        checkpoint_seq: checkpointSeq, snapshot_block: snapshotBlock
    };
}

function validTxid(value){
    const txid = String(value || '').toLowerCase();
    return /^[0-9a-f]{64}$/.test(txid) ? txid : null;
}

module.exports = {

    ...signedMethods,
    ...discoveryMethods.methods,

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

    // A co-signed body is durable evidence of the exact leader, sequence and root this
    // hub admitted. Rebuild the volatile observation after restart from that body plus
    // the checkpoint identity bound by the root-only FINALIZED signature.
    async recoverObservedRootArchiveKey(d, sender){
        const batchSeq = Number(d && d.batch_seq);
        const cp = finalizedCheckpoint(d);
        if(!cp) return null;
        const cached = this.observedRootArchiveKey(batchSeq, sender);
        if(cached && String(cached.cp.chain) === cp.chain &&
           String(cached.cp.network) === cp.network &&
           Number(cached.cp.block_index) === cp.block_index &&
           Number(cached.cp.checkpoint_seq) === cp.checkpoint_seq &&
           String(cached.row_root) === String(d.row_root || '').toLowerCase() &&
           Number(cached.row_count) === Number(d.row_count) &&
           Number(cached.match_count) === Number(d.match_count)) return cached;
        const network = String(d && d.network || '');
        const rowRoot = String(d && d.row_root || '').toLowerCase();
        if(!ROOT.test(rowRoot)) return null;
        const read = this.db && (typeof this.db.getAnchorRootBatchMetadata === 'function'
            ? this.db.getAnchorRootBatchMetadata.bind(this.db)
            : typeof this.db.getAnchorRootBatch === 'function'
                ? this.db.getAnchorRootBatch.bind(this.db) : null);
        const rows = read ? await read(network, rowRoot) : [];
        const held = rows && rows[0];
        if(held && (!SETTLED_STATUSES.has(String(held.status)) ||
           String(held.author || '').toLowerCase() !== String(sender || '').toLowerCase() ||
           Number(held.batch_seq) !== batchSeq || Number(held.row_count) !== Number(d.row_count) ||
           Number(held.match_count) !== Number(d.match_count))) return null;
        let recovered = {
            cp, row_root: rowRoot, row_count: Number(d.row_count),
            match_count: Number(d.match_count)
        };
        // A durable held body is prior authenticated evidence and may rebuild the
        // cache immediately. A bodyless FINALIZED stays ephemeral until its root is
        // proven on chain by handleFinalized.
        if(held){
            this.recordObservedRootArchiveKey(batchSeq, sender, {
                cp, rowRoot, rowCount: Number(d.row_count), matchCount: Number(d.match_count)
            });
            recovered = this.observedRootArchiveKey(batchSeq, sender);
        }
        // Compatibility for database adapters that do not yet expose the metadata-only
        // read. The production adapter does, so replay intake never pulls body_json here.
        if(held && typeof held.body_json === 'string'){
            recovered.heldBodyJson = held.body_json;
            recovered.heldStatus = String(held.status);
        }
        return recovered;
    },

    // A root-form head confirmed on chain: the body this hub already holds becomes anchored
    // at the DOGE block the verification read, and a hub that never saw the body asks its
    // peers for it. The store accepts a peer body only when its count and root match the
    // signed values.
    async settleObservedRootArchive(d, sender){
        const key = this.observedRootArchiveKey(Number(d.batch_seq), sender);
        if(!key || !d.txid) return false;
        // Every caller, including a v1.0.10 formless FINALIZED, must prove the exact
        // row root. A wrapper-only verdict can never authorize root settlement.
        if(await this.verifyRootArchiveOnChain(d, key) !== 'verified') return false;
        const network = String(key.cp.network);
        const dogeBlock = Number.isSafeInteger(key.doge_block) ? key.doge_block : null;
        const held = typeof key.heldBodyJson === 'string' ? [{
            status: key.heldStatus, body_json: key.heldBodyJson
        }] : await this.db.getAnchorRootBatch(network, key.row_root);
        if(held && held.length){
            if(String(held[0].status) !== 'anchored' &&
               typeof this.settleRootArchiveBody === 'function' && typeof held[0].body_json === 'string'){
                delete key.heldBodyJson;
                delete key.heldStatus;
                await this.settleRootArchiveBody({
                    network, rowRoot: key.row_root, author: String(sender).toLowerCase(),
                    batchSeq: Number(d.batch_seq), rowCount: key.row_count,
                    matchCount: key.match_count, anchorTxid: String(d.txid), dogeBlock,
                    chain: key.cp.chain, blockIndex: key.cp.block_index,
                    checkpointSeq: key.cp.checkpoint_seq
                }, held[0].body_json);
                return true;
            }
            delete key.heldBodyJson;
            delete key.heldStatus;
            const moved = await this.db.updateAnchorRootBatchAnchored(network, key.row_root, String(d.txid), dogeBlock);
            if(moved && moved.changed && typeof this.broadcastAnchoredRootBatch === 'function')
                await this.broadcastAnchoredRootBatch(network, key.row_root, !!moved.anchored);
            return true;
        }
        return this.requestRootArchiveRows({
            network, row_root: key.row_root, author: String(sender).toLowerCase(),
            batch_seq: Number(d.batch_seq), row_count: key.row_count,
            match_count: key.match_count, anchor_txid: String(d.txid), doge_block: dogeBlock,
            chain: key.cp.chain, block_index: key.cp.block_index,
            checkpoint_seq: key.cp.checkpoint_seq
        });
    },

    async verifyRootArchivePublisher(d, key, expectedPublisher){
        const expected = String(expectedPublisher || '').toLowerCase();
        if(!/^[0-9a-f]{64}$/.test(expected)) return 'rejected:publisher';
        const txid = validTxid(d && d.txid);
        if(!txid) return 'rejected:txid';
        const anchors = [];
        let after = null;
        for(let page = 0; page < ROOT_DISCOVERY_PAGE_LIMIT; page++){
            const params = { txid };
            if(after !== null) params.after_action_index = after;
            let response;
            try {
                response = await this.indexerCall('DOGE', 'getanchorconfirmations', params);
            } catch(_error){ return 'unreachable'; }
            if(!response || !Array.isArray(response.anchors)) return 'absent';
            anchors.push(...response.anchors);
            if(response.truncated !== true) break;
            const next = Number(response.next_after_action_index);
            if(!Number.isSafeInteger(next) || next < 0 || (after !== null && next <= after))
                return 'rejected:publisher-proof';
            after = next;
            if(page + 1 === ROOT_DISCOVERY_PAGE_LIMIT) return 'rejected:publisher-proof';
        }
        const root = discoveryMethods.discoveryRoot(anchors, txid, this.dogeConfirmations);
        if(!root || root.author !== expected || root.batchSeq !== Number(d.batch_seq) ||
           root.rowRoot !== key.row_root || root.rowCount !== key.row_count ||
           root.matchCount !== key.match_count || root.cp.chain !== key.cp.chain ||
           root.cp.network !== key.cp.network || root.cp.block_index !== key.cp.block_index ||
           root.cp.checkpoint_seq !== key.cp.checkpoint_seq) return 'rejected:publisher';
        return 'verified';
    },

    async verifyRootArchiveOnChain(d, key, expectedPublisher){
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
        if(Number(row.match_batch_seq) !== Number(d.batch_seq)) return 'rejected:batch-seq';
        if(!(Number(row.confirmations) >= this.dogeConfirmations)) return 'shallow';
        if(expectedPublisher){
            const publisher = await this.verifyRootArchivePublisher(d, key, expectedPublisher);
            if(publisher !== 'verified') return publisher;
        }
        // The block the anchor sits in, kept on the observed key for the settle that follows.
        const dogeBlock = row.block_index_doge == null ? NaN : Number(row.block_index_doge);
        if(Number.isSafeInteger(dogeBlock) && dogeBlock > 0) key.doge_block = dogeBlock;
        return 'verified';
    }
};
