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

module.exports = {
    // Stream an anchored root batch this hub has ALREADY committed to hub-DB mirror
    // subscribers: the batch row first, then its leaves in leaf order, because a mirror
    // admits a leaf only once its anchored batch is present. withRows is false when only
    // the batch's txid or DOGE block changed. Never throws: the rows are durable, so an
    // undeliverable read-back forces subscriber resync, which re-pages the snapshot
    // feed, the same repair broadcastRewardAttestationRow uses.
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
            const rows = batch && withRows ? await this.db.findAnchorRootRowsAnchoredByRoot(network, rowRoot) : [];
            if (!batch) failure = 'the committed batch read back empty';
            else if (withRows && rows.length !== Number(batch.row_count)) failure = 'the committed leaves read back short';
            else {
                b.broadcastRow({ table: 'anchor_root_batches', row: batch });
                for (const row of rows) b.broadcastRow({ table: 'anchor_root_rows', row });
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
