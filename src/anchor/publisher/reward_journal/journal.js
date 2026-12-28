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
 * ANCHOR publisher - restart-surviving journal of deferred reward attestations
 *
 * Every entry in the deferred reward-attestation queue (reward_defer.js) is also
 * kept as one consensus_state row until the drain settles it, and start() rebuilds
 * the queue from those rows, so a restart inside the DOGE confirmation window keeps
 * the reward.
 *
 ********************************************************************/

'use strict';

const crypto = require('crypto');
const { setImmediate: nextTurn } = require('node:timers/promises');
const { getLogger } = require('../../../observability');
const logger = getLogger();

// consensus_state key prefix for one pending reward attestation. The queue key
// (reward type, round, snapshot block, publisher, txid) is far longer than the
// table's 64-character key_name, so a digest of it follows the prefix.
const REWARD_JOURNAL_PREFIX = 'xancreward_pending:';
const REWARD_JOURNAL_DIGEST_CHARS = 44;

// How long one read of the journal may take. start() waits for the first one, so a read
// that never settles delays start by this much and no more.
const REWARD_JOURNAL_READ_MS = 10000;

// Persisted, not rebuilt from chain: the XANCPUB quorum the row carries is held only
// in the attestation round's memory, and no DOGE indexer RPC serves the v0/v1 tail.
// These are the fields the drain needs after a restart; `at` keeps the TTL counting
// from the first queueing. Rows an older version wrote carry no `relayers`.
const JOURNAL_FIELDS = ['chain', 'network', 'blockIndex', 'checkpointSeq', 'txid', 'anchorVersion',
                        'rewardType', 'roundReference', 'snapshotBlock', 'publisher', 'attestSigs',
                        'federate', 'relayers', 'at'];

function journalKey(key){
    let digest = crypto.createHash('sha256').update(String(key)).digest('hex');
    return REWARD_JOURNAL_PREFIX + digest.slice(0, REWARD_JOURNAL_DIGEST_CHARS);
}

function journalValue(key, e){
    let entry = {};
    for(let f of JOURNAL_FIELDS) if(e[f] !== undefined) entry[f] = e[f];
    return JSON.stringify({ key: key, entry: entry });
}

// One stored row back to { key, entry }, or null for a row that is not a whole entry.
// A restored entry still earns nothing on its own: the drain re-proves its anchor
// mined and bound before it writes, exactly as for an entry queued in this process.
function parseJournalRow(row){
    let saved;
    try { saved = JSON.parse(row.value); } catch(_e){ return null; }
    let e = saved && saved.entry;
    if(!e || typeof saved.key !== 'string' || journalKey(saved.key) !== String(row.key_name)) return null;
    if(!e.txid || !e.publisher || !Array.isArray(e.attestSigs) || e.attestSigs.length === 0) return null;
    if(!Number.isFinite(Number(e.at))) return null;
    // A time ahead of this clock would outlive the TTL, so it counts from now.
    return { key: saved.key, entry: Object.assign({}, e, { at: Math.min(Number(e.at), Date.now()) }) };
}

// Settle as `read` does, or reject once REWARD_JOURNAL_READ_MS pass; a late reply is dropped.
function withinReadLimit(read){
    let timer;
    const limit = new Promise((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error('no answer in ' + REWARD_JOURNAL_READ_MS + 'ms')), REWARD_JOURNAL_READ_MS);
        if(timer.unref) timer.unref();
    });
    return Promise.race([read, limit]).finally(() => clearTimeout(timer));
}

module.exports = {

    // In-flight journal writes by queue key, so a drop can wait for the row it deletes.
    rewardJournalWrites(){
        if(!this._rewardJournalWrites) this._rewardJournalWrites = new Map();
        return this._rewardJournalWrites;
    },

    // Store one queued entry, after any earlier write or delete of the same row, so the
    // row always ends as the queue does. While the journal is unread the write adds a row but
    // never replaces one, because a saved entry this hub has not seen may stand there; the
    // restore settles which of the two is kept. Never throws: a failed write leaves the entry in
    // memory, where the drain still proves and writes it unless the process restarts first.
    persistDeferredRewardAttest(key, e){
        let write = Promise.resolve(this.rewardJournalWrites().get(key))
            .then(() => this.rewardJournalRead())
            .then((read) => {
                let value = journalValue(key, this._deferredRewardAttest.get(key) || e);
                return read ? this.db.setConsensusState(journalKey(key), value, value)
                            : this.db.createConsensusStateIfAbsent(journalKey(key), value);
            })
            .then(() => true, (err) => {
                logger.warn('StateAnchorPublisher: could not journal reward attestation ' + key + ' (' +
                            (err && err.message) + '); it is held in memory only and a restart forfeits it');
                return false;
            });
        this.rewardJournalWrites().set(key, write);
        return write;
    },

    // Take an entry out of the queue (synchronously, for the queue-full path) and delete
    // its row after the row's own write settles, so a late INSERT cannot revive it on the
    // next boot. The delete waits one turn of the event loop and is skipped when the same
    // entry was stored again by then: that write replaces the row, so the row is never
    // missing in between. Never throws: a row left behind is restored and re-proved, and
    // a repeated attestation write is an INSERT IGNORE no-op.
    async dropDeferredRewardAttest(key){
        this._deferredRewardAttest.delete(key);
        let writes = this.rewardJournalWrites();
        let removal = Promise.resolve(writes.get(key))
            .then(() => nextTurn())
            .then(() => {
                if(writes.get(key) !== removal || this._deferredRewardAttest.has(key)) return undefined;
                return this.db.deleteConsensusState(journalKey(key));
            })
            .catch((err) => {
                logger.warn('StateAnchorPublisher: could not delete the journal row of reward attestation ' + key +
                            ' (' + (err && err.message) + '); the next boot restores and re-proves it');
            });
        writes.set(key, removal);
        await removal;
        if(writes.get(key) === removal) writes.delete(key);
    },

    // Rebuild the queue from the journal once per process (start(), or the next drain if
    // that read failed). Entries keep their original `at`, so the TTL and the watermark
    // hold in deferredRewardAttestFloor count from the first queueing, and the queue is
    // re-ordered oldest first for the queue-full drop. Callers that overlap share one read,
    // so a second read cannot bring back an entry dropped since the first.
    restoreDeferredRewardAttest(){
        if(this._rewardJournalRestored) return Promise.resolve(true);
        if(!this._rewardJournalRestore)
            this._rewardJournalRestore = this.readRewardJournal()
                .finally(() => { this._rewardJournalRestore = null; });
        return this._rewardJournalRestore;
    },

    // Are there saved entries this publisher would drain but has not seen? The admission sampler
    // holds the reward watermark meanwhile. A disabled publisher never reads its journal.
    rewardJournalUnread(){
        return this.enabled !== false && !this._rewardJournalRestored;
    },

    // Has the journal been read? The first caller reads it, and callers that overlap share that
    // read. After a failed read only the drain tries again, on its timer, so a peer's relays
    // cannot start one scan of the table each while the database is failing.
    rewardJournalRead(){
        if(this._rewardJournalReadFailed && !this._rewardJournalRestore) return Promise.resolve(false);
        return this.restoreDeferredRewardAttest();
    },

    async readRewardJournal(){
        let rows;
        try {
            rows = await withinReadLimit(this.db.findConsensusStateByPrefix(REWARD_JOURNAL_PREFIX));
        } catch(err){
            this._rewardJournalReadFailed = true;
            logger.warn('StateAnchorPublisher: could not read the reward-attestation journal (' +
                        (err && err.message) + '); the next drain retries');
            return false;
        }
        this.mergeSavedRewardAttest((Array.isArray(rows) ? rows : []).map(parseJournalRow).filter(Boolean));
        return true;
    },

    // Join the saved entries with those queued before the read. For the same reward and txid the
    // saved entry stands, except that this hub's own publish replaces what a peer relayed.
    mergeSavedRewardAttest(rows){
        const queue = this._deferredRewardAttest;
        const ownPublish = s => Boolean((queue.get(s.key) || {}).federate) && !s.entry.federate;
        let replaced = rows.filter(ownPublish).map(s => s.key);
        let saved = rows.filter(s => !ownPublish(s));
        let merged = [...new Map([...queue].concat(saved.map(s => [s.key, s.entry])))]
            .sort((a, b) => Number(a[1].at) - Number(b[1].at));
        queue.clear();
        for(let [key, e] of merged) queue.set(key, e);
        this._rewardJournalRestored = true;
        this._rewardJournalReadFailed = false;
        for(let key of replaced) this.persistDeferredRewardAttest(key, queue.get(key));
        if(saved.length > 0)
            logger.info('StateAnchorPublisher: restored ' + saved.length + ' pending reward attestation(s) ' +
                        'from the journal; each is re-proved on DOGE before its row is written');
    }

};
