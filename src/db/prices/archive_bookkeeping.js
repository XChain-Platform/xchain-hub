/*********************************************************************
 *
 * Copyright © 2025–2026 Dankest, LLC
 * Based on XChain Platform by Dankest, LLC – https://dankest.llc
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
 * XChain Hub - ANCHOR archive bookkeeping queries for the price tables.
 *
 * Owns src/sql/archive_price_tombstones.sql and the archive bookkeeping columns
 * on price_snapshots, including archive_pending from the dated migration.
 * src/db/index.js installs every method below on Database.prototype, so callers keep
 * writing db.<method>().
 *
 * price_snapshots rows are mutated in place and hard-deleted by a source-chain
 * retraction, so the archive moves them by whole round and records what it carried:
 * a row is pending again when its status, batch_block_time, consensus_proof digest,
 * reference_block or source_action_index differs from the stamp, and a deleted row
 * leaves a tombstone.
 *
 ********************************************************************/

const PENDING_PRICE_READ_PREDICATE = 'archive_pending = 1';
const PENDING_PRICE_STAMP_PREDICATE =
    '(batch_seq IS NULL OR archived_status <> status OR archived_batch_block_time <> batch_block_time ' +
    'OR archived_proof_sha <> SHA2(consensus_proof, 256) ' +
    'OR NOT (archived_reference_block <=> reference_block) ' +
    'OR NOT (archived_source_action_index <=> source_action_index))';
const PENDING_PRICE_INDEX = 'idx_archive_pending_round';

const ARCHIVABLE_PRICE_PROOF_PREDICATE = 'status <> \'skipped\' AND consensus_proof NOT LIKE \'["%\'';

const NO_LIVE_PRICE_ROW =
    'NOT EXISTS (SELECT 1 FROM price_snapshots p WHERE p.round_number = archive_price_tombstones.round_number ' +
    'AND p.coin_pair = archive_price_tombstones.coin_pair)';

module.exports = {

    async getPriceTombstoneByRoundAndPair(roundNumber, coinPair) {
        return this.doQuery(
            'SELECT round_number, coin_pair FROM archive_price_tombstones WHERE round_number = ? AND coin_pair = ?',
            [roundNumber, coinPair]);
    },

    // The lowest pending round numbers, a round pending when any one of its pairs is.
    async findPriceSnapshotRoundsByBatchSeq(network, limit) {
        if(limit === undefined){ limit = network; network = ''; }
        if(!network && this.pool) network = this.archiveQuarantineNetwork || '';
        const quarantine = network ?
            " AND NOT EXISTS (SELECT 1 FROM anchor_row_quarantine q WHERE q.network = ? AND q.kind = 'price_snapshots' " +
            "AND q.row_key = CONCAT(price_snapshots.round_number, ':', price_snapshots.coin_pair) AND q.released_at IS NULL) " : ' ';
        return this.doQuery(
            'SELECT DISTINCT round_number FROM price_snapshots FORCE INDEX (' + PENDING_PRICE_INDEX + ') WHERE ' +
            PENDING_PRICE_READ_PREDICATE +
            ' AND ' + ARCHIVABLE_PRICE_PROOF_PREDICATE +
            quarantine + 'ORDER BY round_number ASC LIMIT ?', network ? [String(network), limit] : [limit]);
    },

    // The same page from `minRound` up, so pending rounds the archive leader omits below
    // the federation's common floor do not hold the page's head forever.
    async findPriceSnapshotRoundsByBatchSeqFromRound(network, minRound, limit) {
        if(limit === undefined){ limit = minRound; minRound = network; network = ''; }
        if(!network && this.pool) network = this.archiveQuarantineNetwork || '';
        const quarantine = network ?
            "AND NOT EXISTS (SELECT 1 FROM anchor_row_quarantine q WHERE q.network = ? AND q.kind = 'price_snapshots' " +
            "AND q.row_key = CONCAT(price_snapshots.round_number, ':', price_snapshots.coin_pair) AND q.released_at IS NULL) " : '';
        return this.doQuery(
            'SELECT DISTINCT round_number FROM price_snapshots FORCE INDEX (' + PENDING_PRICE_INDEX + ') WHERE ' +
            PENDING_PRICE_READ_PREDICATE +
            ' AND ' + ARCHIVABLE_PRICE_PROOF_PREDICATE + ' AND round_number >= ? ' +
            quarantine + 'ORDER BY round_number ASC LIMIT ?', network ? [minRound, String(network), limit] : [minRound, limit]);
    },

    // Every row of the given rounds, pending or not, so a round is archived whole.
    async findPriceSnapshotsForArchiveRounds(network, rounds) {
        if(rounds === undefined){ rounds = network; network = ''; }
        if(!network && this.pool) network = this.archiveQuarantineNetwork || '';
        if (!rounds || rounds.length === 0) return [];
        const quarantine = network ?
            " AND NOT EXISTS (SELECT 1 FROM anchor_row_quarantine q WHERE q.network = ? AND q.kind = 'price_snapshots' " +
            "AND q.row_key = CONCAT(price_snapshots.round_number, ':', price_snapshots.coin_pair) AND q.released_at IS NULL) " : ' ';
        return this.doQuery(
            'SELECT * FROM price_snapshots WHERE round_number IN (' + rounds.map(() => '?').join(', ') + ') ' +
            'AND ' + ARCHIVABLE_PRICE_PROOF_PREDICATE +
            quarantine + 'ORDER BY round_number ASC, coin_pair ASC', network ? rounds.concat([String(network)]) : rounds);
    },

    // Stamps one price row with the batch and the values the archive carried. Guarded
    // twice: on those values still being the row's current ones, so a mutation between
    // build and back-fill leaves the row pending; and on the row still being pending, so
    // a row an earlier round already covered is not restamped.
    async updatePriceSnapshotArchiveBatchSeq(batchSeq, status, batchBlockTime, proofSha,
                                              referenceBlock, sourceActionIndex, roundNumber, coinPair) {
        return this.doQuery(
            'UPDATE price_snapshots SET batch_seq = ?, archived_status = ?, archived_batch_block_time = ?, ' +
            'archived_proof_sha = ?, archived_reference_block = ?, archived_source_action_index = ? ' +
            'WHERE round_number = ? AND coin_pair = ? AND status = ? AND batch_block_time = ? ' +
            'AND SHA2(consensus_proof, 256) = ? AND reference_block <=> ? AND source_action_index <=> ? AND ' +
            PENDING_PRICE_STAMP_PREDICATE,
            [batchSeq, status, batchBlockTime, proofSha, referenceBlock, sourceActionIndex,
                roundNumber, coinPair, status, batchBlockTime, proofSha, referenceBlock, sourceActionIndex]);
    },

    // Records the (round, pair) keys a retraction is about to delete. It uses the exact
    // range, generation and keep-round tail from deletePriceSnapshotsForRetraction, then
    // narrows it to rows an archive already carried because only those need a tombstone.
    async insertPriceTombstonesForRetraction(sourceChain, from, to, gen, bounded, fenced, keepRounds) {
        let col = 'source_action_index';
        let where = 'source_chain = ? AND ' + col + (bounded ? ' >= ? AND ' + col + ' <= ?' : ' >= ?') + (fenced ? ' AND push_generation <= ?' : '');
        let args = [sourceChain, from];
        if (bounded) args.push(to);
        if (fenced) args.push(gen);
        if (Array.isArray(keepRounds) && keepRounds.length > 0) {
            where += ' AND round_number NOT IN (' + keepRounds.map(() => '?').join(',') + ')';
            args.push(...keepRounds);
        }
        return this.doQuery(
            'INSERT INTO archive_price_tombstones (round_number, coin_pair) ' +
            'SELECT round_number, coin_pair FROM price_snapshots WHERE ' + where + ' AND batch_seq IS NOT NULL ' +
            'ON DUPLICATE KEY UPDATE archive_price_tombstones.batch_seq = NULL', args);
    },

    // Tombstones the archive still owes: unstamped, and no live row holds the key, since a
    // round republished at the same key supersedes its tombstone.
    async findPriceTombstonesByBatchSeq(network, limit) {
        if(limit === undefined){ limit = network; network = ''; }
        if(!network && this.pool) network = this.archiveQuarantineNetwork || '';
        const quarantine = network ?
            " AND NOT EXISTS (SELECT 1 FROM anchor_row_quarantine q WHERE q.network = ? AND q.kind = 'price_tombstones' " +
            "AND q.row_key = CONCAT(archive_price_tombstones.round_number, ':', archive_price_tombstones.coin_pair) AND q.released_at IS NULL) " : ' ';
        return this.doQuery(
            'SELECT round_number, coin_pair FROM archive_price_tombstones WHERE batch_seq IS NULL AND ' +
            NO_LIVE_PRICE_ROW +
            quarantine + 'ORDER BY round_number ASC, coin_pair ASC LIMIT ?', network ? [String(network), limit] : [limit]);
    },

    // Stamps a tombstone once. Refused when a live row has appeared at the key since the
    // batch was built.
    async updatePriceTombstoneArchiveBatchSeq(batchSeq, roundNumber, coinPair) {
        return this.doQuery(
            'UPDATE archive_price_tombstones SET batch_seq = ? WHERE round_number = ? AND coin_pair = ? ' +
            'AND batch_seq IS NULL AND ' + NO_LIVE_PRICE_ROW,
            [batchSeq, roundNumber, coinPair]);
    }
};
