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
 *
 * ANCHOR publisher - archive round row gathering
 *
 * The leader reads the pending rows here and fingerprints them, so a set that repeats the
 * last complete publish is not archived twice.
 *
 ********************************************************************/

'use strict';

const crypto = require('crypto');
const { listIdsOf } = require('../list/list_rows_select.js');
const { getLogger } = require('../../../../observability');
const logger = getLogger();

module.exports = {

    // The pending rows, or null when there are none or they repeat the last complete
    // publish. Fingerprinted here, before buildSizedArchive trims the set in place.
    async gatherUnpublishedArchiveRows(network){
        const rows = await this.gatherArchiveRows(network);
        if(!rows) return null;
        rows.rowsFingerprint = this.archiveRowsFingerprint(rows);
        return this.archiveRepeatsLastPublish(rows.rowsFingerprint) ? null : rows;
    },

    // Digest of the gathered row set: each row's identity plus the fields whose change
    // makes it pending again (the same fields the back-fill stamps), so a mutated or
    // new row changes the digest while an unchanged re-gather reproduces it.
    archiveRowsFingerprint(rows){
        const sha = (value) => crypto.createHash('sha256').update(String(value)).digest('hex');
        const pick = (list, fn) => (list || []).map(fn);
        const shape = {
            matches: pick(rows.matches, m => [m.match_id, m.status]),
            calls: pick(rows.calls, c => [c.call_id, c.phase, c.status]),
            rewards: pick(rows.rewards, r => [r.reward_type, r.round_number, r.validator_pubkey, r.round_qualifier]),
            bridges: pick(rows.bridges, r => [r.transfer_id, r.status]),
            policies: pick(rows.policies, r => [r.snapshot_id]),
            lists: listIdsOf(rows.lists).map(r => [r.snapshot_id]),
            checkpoints: pick(rows.checkpoints, r => [r.chain, r.network, r.checkpoint_seq]),
            prices: pick(rows.prices, r => [r.round_number, r.coin_pair, r.status, r.batch_block_time,
                                            sha(r.consensus_proof)]),
            tombstones: pick(rows.tombstones, r => [r.round_number, r.coin_pair])
        };
        return sha(JSON.stringify(shape, (_k, v) => typeof v === 'bigint' ? String(v) : v));
    },

    // A complete publish stamps its rows, so gathering the identical set again means
    // the stamps did not take and another round would pay DOGE to repeat an archive
    // already on chain (batches 151 to 156 on the rail, one spend per wake). Skip it
    // until a row is added or changes. The memory is per process: a restart allows
    // one repeat.
    archiveRepeatsLastPublish(fingerprint){
        if(!fingerprint || fingerprint !== this._lastPublishedArchiveFingerprint) return false;
        this._pendingMatches = 0;
        if(this._archiveRepeatLoggedFingerprint !== fingerprint){
            this._archiveRepeatLoggedFingerprint = fingerprint;
            logger.warn('StateAnchorPublisher: pending archive rows are the set batch ' +
                        this._lastPublishedArchiveBatchSeq + ' already published; not publishing ' +
                        'them again until a row is added or changes');
        }
        return true;
    },

};
