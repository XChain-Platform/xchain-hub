/*********************************************************************
 *
 * Copyright © 2025-2026 Dankest, LLC
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * XChain Hub - live hub-DB mirror stream of anchored form-2 archive batches
 *
 ********************************************************************/

'use strict';

const { getLogger } = require('../../../../observability');
const logger = getLogger();
const LIVE_ROOT_BODY_MAX = 256 * 1024;
const LIVE_ROOT_LEAF_MAX = 32;

function broadcastBatchRow(broadcaster, batch){
    broadcaster.broadcastRow({ table: 'anchor_root_batches', row: {
        id: batch.id, network: batch.network, row_root: batch.row_root,
        author: batch.author, batch_seq: batch.batch_seq,
        row_count: batch.row_count, match_count: batch.match_count,
        body_json: batch.body_json,
        status: batch.status, anchor_txid: batch.anchor_txid,
        doge_block: batch.doge_block, created_at: batch.created_at,
        updated_at: batch.updated_at
    }});
}

module.exports = {
    // Mirror subscribers use the hub-DB channel, not the 1 MiB gossip transport. Stream
    // the same batch body and leaves the snapshot path serves so a live-only consumer
    // never ends up with a leafless root.
    async broadcastAnchoredRootBatch(network, rowRoot, withRows) {
        const b = this.hub && this.hub.hubDbBroadcaster;
        if (!b || typeof b.broadcastRow !== 'function') return;
        if (b.subscribers && b.subscribers.size === 0) return;
        // Only sockets that asked for the optional root tables receive them.
        if (typeof b.getSubscriberCountFor === 'function' && b.getSubscriberCountFor('anchor_root_batches') === 0) return;
        let failure = null;
        try {
            const batches = await this.db.getAnchorRootBatchAnchored(network, rowRoot);
            const batch = batches && batches[0];
            if (!batch) failure = 'the committed batch read back empty';
            else {
                const wantsRows = withRows && typeof b.getSubscriberCountFor === 'function' &&
                    b.getSubscriberCountFor('anchor_root_rows') > 0;
                const largeBatch = Buffer.byteLength(String(batch.body_json), 'utf8') > LIVE_ROOT_BODY_MAX ||
                    Number(batch.row_count) > LIVE_ROOT_LEAF_MAX;
                let leaves = null;
                // A batch and all of its leaves can exceed both the socket byte ceiling
                // and the broadcaster's 50-message backpressure window. For a large
                // root, use the sanctioned retryable close so the consumer re-fetches
                // both byte-bounded REST snapshot pages instead of holding half a batch.
                if(wantsRows && largeBatch &&
                   typeof b.dropAllForResync === 'function'){
                    b.dropAllForResync('large anchor_root batch available', 'anchor_root_rows');
                }
                // For a small live stream, prove the committed leaf set is complete
                // before advertising its batch row. A short read must force the same
                // retryable snapshot repair as any other mirror gap.
                if(wantsRows && !largeBatch){
                    if(typeof this.db.findAnchorRootRowsAnchoredByRoot !== 'function')
                        throw new Error('the committed leaf reader is unavailable');
                    leaves = await this.db.findAnchorRootRowsAnchoredByRoot(network, rowRoot);
                    if(!Array.isArray(leaves) || leaves.length !== Number(batch.row_count))
                        throw new Error('the committed leaf read returned ' +
                            (Array.isArray(leaves) ? leaves.length : 0) + ' of ' + batch.row_count);
                }
                if(typeof b.getSubscriberCountFor === 'function' &&
                   b.getSubscriberCountFor('anchor_root_batches') === 0) return;
                broadcastBatchRow(b, batch);
                if(wantsRows && typeof this.db.findAnchorRootRowsAnchoredByRoot === 'function' &&
                   b.getSubscriberCountFor('anchor_root_rows') > 0){
                    if(leaves === null)
                        leaves = await this.db.findAnchorRootRowsAnchoredByRoot(network, rowRoot);
                    for(const leaf of (leaves || []))
                        b.broadcastRow({ table: 'anchor_root_rows', row: leaf });
                }
                return;
            }
        } catch (err) {
            failure = (err && err.message) ? err.message : String(err);
        }
        logger.error('StateAnchorPublisher: could not stream anchored root batch ' + network + '/' + rowRoot +
            ' to mirror subscribers (' + failure + '); forcing subscriber resync');
        try { if (typeof b.dropAllForResync === 'function') b.dropAllForResync('anchor_root mirror gap', 'anchor_root_batches'); }
        catch (_e) { /* the repair itself must never fail a committed batch */ }
    },
};
