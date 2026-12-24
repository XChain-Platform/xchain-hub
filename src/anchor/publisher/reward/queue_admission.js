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
 * ANCHOR publisher - admission to the deferred reward queue
 *
 * Applies the rules of relay_share.js to the live queue and its journal: a repeated
 * reward and txid, a full queue, and an entry replaced while the drain judges it.
 *
 ********************************************************************/

'use strict';

const { isRelayed, keyToDrop, newQueueEntry, replacementEntry } = require('./relay_share.js');
const { getLogger } = require('../../../observability');
const logger = getLogger();

module.exports = {

    // The same reward and txid while its dropped row is still being removed: the entry is
    // stored first and queued second, so the queue never holds one that a crash would lose.
    async storeThenQueueRewardAttest(key, e){
        await this.persistDeferredRewardAttest(key, newQueueEntry(e, Date.now()));
        const queued = this.queueRewardAttest(key, e);
        if(!this._deferredRewardAttest.has(key)) this.dropDeferredRewardAttest(key);
        return queued;
    },

    // The same reward and txid again: one entry serves every relayer that sent it.
    requeueRewardAttest(key, e){
        const queue = this._deferredRewardAttest;
        const entry = queue.get(key);
        const next = replacementEntry(entry, e, Date.now());
        if(next){
            queue.delete(key);      // a fresh lifetime goes to the back of the queue
            queue.set(key, next);
            return this.persistDeferredRewardAttest(key, next);
        }
        const relayer = String(e.relayer || '');
        if(!e.federate && isRelayed(entry) && !entry.relayers.includes(relayer)){
            entry.relayers.push(relayer);
            return this.persistDeferredRewardAttest(key, entry);
        }
        const pending = this.rewardJournalWrites().get(key);
        if(!pending) return this.persistDeferredRewardAttest(key, entry);
        return pending.then(ok => ok || this.persistDeferredRewardAttest(key, entry));
    },

    // Free one slot for a new entry when the queue is full (reward/relay_share.js holds the
    // rules). False when the entry is a relay that must be refused.
    makeRewardQueueRoom(key, e){
        if(this._deferredRewardAttest.size < this.announceQueueMax) return true;
        const now = Date.now();
        const drop = keyToDrop(this._deferredRewardAttest, newQueueEntry(e, now),
            entry => now - Number(entry.at) > this.announceRetryTtlMs);
        logger.warn('StateAnchorPublisher: deferred reward-attestation queue full (' + this.announceQueueMax + '); ' +
                    (drop === null ? 'refused relayed entry ' + key : 'dropped entry ' + drop));
        if(drop === null) return false;
        this.dropDeferredRewardAttest(drop);
        return true;
    },

    // Did a newer copy replace this entry while the drain was judging it? The newer copy may
    // carry other checkpoint fields or the fan-out duty, so the next pass judges it afresh.
    rewardEntryReplaced(key, e){
        const queued = this._deferredRewardAttest.get(key);
        return queued !== undefined && queued !== e;
    }

};
