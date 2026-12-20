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
 * XChain Hub - query methods for the ANCHOR publishing tables.
 *
 * Owns the ANCHOR marker, reward-attestation and root-row store tables.
 * src/db/index.js installs every method below on Database.prototype, so callers
 * keep writing db.<method>() and never see which file the query lives in.
 *
 * Add a query as one more object-literal method before the closing brace: one
 * statement per method, ? placeholders, and a get/find/create/update/set/delete/
 * is/has verb prefix naming the table family it reads.
 *
 ********************************************************************/

// The anchor_reward_attestations columns a hub-DB mirror receives, shared by the REST
// bootstrap page (findAnchorRewardAttestations) and the live stream's read-back
// (getAnchorRewardAttestation) so a reconnecting mirror and a streaming mirror hold the
// same row. admit_block_btc stays off it: the column is hub-only with no writer, and the
// indexer has no such column (it admits this row on snapshot_block plus the mirror
// maturity). Mirroring it needs the indexer DDL and a HUB_SCHEMA_VERSION bump first.
const ANCHOR_REWARD_MIRROR_COLUMNS = [
    'id', 'chain', 'network', 'reward_type', 'round_reference', 'snapshot_block', 'publisher',
    'reward_amount', 'publisher_attestations', 'doge_anchor_txid', 'created_at'
];

const ROOT_BATCH_UPSERT =
    'INSERT INTO anchor_root_batches (network, row_root, author, batch_seq, row_count, match_count, ' +
    'body_json, status, anchor_txid, doge_block) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ' +
    'ON DUPLICATE KEY UPDATE ' +
    "status = CASE WHEN status = 'anchored' THEN status WHEN VALUES(status) = 'anchored' THEN 'anchored' " +
    "WHEN status = 'signed' AND VALUES(status) IN ('proposed', 'abandoned') THEN status ELSE VALUES(status) END, " +
    "author = CASE WHEN VALUES(status) = 'anchored' THEN VALUES(author) ELSE author END, " +
    "batch_seq = CASE WHEN VALUES(status) = 'anchored' THEN VALUES(batch_seq) ELSE batch_seq END, " +
    'anchor_txid = COALESCE(VALUES(anchor_txid), anchor_txid), ' +
    'doge_block = COALESCE(VALUES(doge_block), doge_block)';

function rootBatchArgs(batch) {
    return [batch.network, batch.rowRoot, batch.author, batch.batchSeq, batch.rowCount,
        batch.matchCount, batch.bodyJson, batch.status, batch.anchorTxid || null,
        batch.dogeBlock == null ? null : batch.dogeBlock];
}

function rootRowsInsert(rows) {
    const values = rows.map(() => '(?, ?, ?, ?, ?, ?, ?)').join(', ');
    const args = rows.flatMap(row => [row.network, row.rowRoot, row.leafIndex, row.kind,
        row.rowKey, row.rowJson, row.leafHash]);
    return {
        sql: 'INSERT IGNORE INTO anchor_root_rows ' +
            '(network, row_root, leaf_index, kind, row_key, row_json, leaf_hash) VALUES ' + values,
        args,
    };
}

module.exports = {
    async setAnchorRowQuarantine(network, kind, rowKey, rowHash, reason) {
        return this.doQuery(
            'INSERT INTO anchor_row_quarantine (network, kind, row_key, row_hash, reason) VALUES (?, ?, ?, ?, ?) ' +
            'ON DUPLICATE KEY UPDATE row_hash = VALUES(row_hash), reason = VALUES(reason), ' +
            'last_seen = NOW(), attempts = attempts + 1, released_at = NULL',
            [network, kind, rowKey, rowHash, reason]);
    },

    async findAnchorRowQuarantine(network, limit, offset) {
        return this.doQuery(
            'SELECT network, kind, row_key, row_hash, reason, first_seen, last_seen, attempts ' +
            'FROM anchor_row_quarantine WHERE network = ? AND released_at IS NULL ' +
            'ORDER BY first_seen ASC, kind ASC, row_key ASC LIMIT ? OFFSET ?',
            [network, limit, offset]);
    },

    async findAnchorRowQuarantineDue(network, intervalSec) {
        return this.doQuery(
            'SELECT network, kind, row_key, row_hash, reason, first_seen, last_seen, attempts ' +
            'FROM anchor_row_quarantine WHERE network = ? AND released_at IS NULL ' +
            'AND last_seen <= DATE_SUB(NOW(), INTERVAL ? SECOND) ORDER BY last_seen ASC LIMIT 1000',
            [network, intervalSec]);
    },

    async releaseAnchorRowQuarantine(network, kind, rowKey) {
        return this.doQuery(
            'UPDATE anchor_row_quarantine SET released_at = NOW(), last_seen = NOW() ' +
            'WHERE network = ? AND kind = ? AND row_key = ? AND released_at IS NULL',
            [network, kind, rowKey]);
    },

    // Stores a root batch and all of its leaf rows atomically. A duplicate content address
    // can advance status but cannot replace its immutable body or rows.
    async createAnchorRootBatch(batch, rows) {
        if (!Array.isArray(rows) || rows.length === 0)
            throw new Error('createAnchorRootBatch requires at least one row');
        return this.withTransaction(async conn => {
            await conn.query(ROOT_BATCH_UPSERT, rootBatchArgs(batch));
            const insert = rootRowsInsert(rows);
            await conn.query(insert.sql, insert.args);
        });
    },

    // The batch metadata and exact body used by peer fetches.
    async getAnchorRootBatch(network, rowRoot) {
        return this.doQuery(
            'SELECT network, row_root, author, batch_seq, row_count, match_count, body_json, status, ' +
            'anchor_txid, doge_block FROM anchor_root_batches WHERE network = ? AND row_root = ? LIMIT 1',
            [network, rowRoot]);
    },

    // One paged leaf read for the public rows route.
    async findAnchorRootRows(network, rowRoot, afterLeafIndex, limit) {
        return this.doQuery(
            'SELECT kind, row_key, leaf_index, leaf_hash, row_json FROM anchor_root_rows ' +
            'WHERE network = ? AND row_root = ? AND leaf_index > ? ORDER BY leaf_index ASC LIMIT ?',
            [network, rowRoot, afterLeafIndex, limit]);
    },

    // One bulk read supplies the selected row and every sibling hash for a proof.
    async findAnchorRootProofRows(network, rowRoot) {
        return this.doQuery(
            'SELECT kind, row_key, leaf_index, leaf_hash, row_json FROM anchor_root_rows ' +
            'WHERE network = ? AND row_root = ? ORDER BY leaf_index ASC',
            [network, rowRoot]);
    },

    // An anchored batch is terminal: no update or retention path can lower this status.
    async updateAnchorRootBatchAnchored(network, rowRoot, anchorTxid, dogeBlock) {
        return this.doQuery(
            "UPDATE anchor_root_batches SET status = 'anchored', anchor_txid = ?, doge_block = COALESCE(?, doge_block) " +
            'WHERE network = ? AND row_root = ?',
            [anchorTxid, dogeBlock, network, rowRoot]);
    },

    // Abandon only an unanchored proposal. Signed and anchored copies remain durable.
    async updateAnchorRootBatchAbandoned(network, rowRoot) {
        return this.doQuery(
            "UPDATE anchor_root_batches SET status = 'abandoned' WHERE network = ? AND row_root = ? " +
            "AND status = 'proposed'",
            [network, rowRoot]);
    },

    // Inserts a row into anchor_reward_attestations.
    // Moved here from src/anchor/publisher.js:1498.
    async createAnchorRewardAttestation(rowChain, network, rewardType, roundReference, snapshotBlock, publisher, amount, sigsJson, txid) {
        return this.doQuery('INSERT IGNORE INTO anchor_reward_attestations (chain, network, reward_type, round_reference, snapshot_block, publisher, reward_amount, publisher_attestations, doge_anchor_txid) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)', [rowChain, network, rewardType, roundReference, snapshotBlock, publisher, amount, sigsJson, txid]);
    },

    // Deletes from anchor_published_archives.
    // Moved here from src/anchor/publisher.js:5690.
    async deleteAnchorPublishedArchive(network, batch_seq) {
        return this.doQuery('DELETE FROM anchor_published_archives WHERE network = ? AND batch_seq = ? AND sent_at IS NULL', [network, batch_seq]);
    },

    // Deletes from anchor_published_checkpoints.
    // Moved here from src/anchor/publisher.js:5596.
    async deleteAnchorPublishedCheckpoint(chain, network, checkpoint_seq) {
        return this.doQuery('DELETE FROM anchor_published_checkpoints WHERE chain = ? AND network = ? AND checkpoint_seq = ? AND sent_at IS NULL', [chain, network, checkpoint_seq]);
    },

    // Reads rows from anchor_published_checkpoints.
    // Moved here from src/anchor/publisher.js:5543.
    async findAnchorPublishedCheckpoints(chain, network, checkpoint_seq) {
        return this.doQuery('SELECT chain, network, checkpoint_seq, txid, sent_doge_height, intent_at, sent_at FROM anchor_published_checkpoints WHERE chain = ? AND network = ? AND checkpoint_seq = ?', [chain, network, checkpoint_seq]);
    },

    // Reads this hub's buried checkpoint markers and labels whether each stamp is ours.
    async findOwnAnchorCheckpointStamps(maxSentDogeHeight) {
        return this.doQuery(
            'SELECT sc.chain, sc.network, sc.block_index, sc.checkpoint_seq, sc.snapshot_block, ' +
            'apc.txid, apc.sent_doge_height, sc.anchor_txid = apc.txid AS stamp_owned ' +
            'FROM anchor_published_checkpoints apc JOIN state_checkpoints sc ' +
            'ON sc.chain = apc.chain AND sc.network = apc.network AND sc.checkpoint_seq = apc.checkpoint_seq ' +
            'WHERE apc.txid IS NOT NULL AND apc.sent_doge_height IS NOT NULL AND apc.settled_at IS NULL ' +
            'AND apc.sent_doge_height <= ? AND sc.anchor_txid IS NOT NULL ' +
            'ORDER BY apc.sent_doge_height ASC',
            [maxSentDogeHeight]);
    },

    // Reads rows from anchor_reward_attestations.
    // Moved here from src/api.js:2248.
    async findAnchorRewardAttestations(since, limit) {
        return this.doQuery('SELECT ' + ANCHOR_REWARD_MIRROR_COLUMNS.join(', ') + ' FROM anchor_reward_attestations WHERE id > ? ORDER BY id ASC LIMIT ?', [since, limit]);
    },

    // Reads one row from anchor_published_archives.
    // Moved here from src/anchor/publisher.js:5634.
    async getAnchorPublishedArchive(network) {
        return this.doQuery('SELECT network, batch_seq, txid, intent_at, sent_at FROM anchor_published_archives WHERE network = ? AND settled_at IS NULL ORDER BY intent_at DESC LIMIT 1', [network]);
    },

    // Reads one row from anchor_reward_attestations.
    // Moved here from src/anchor/publisher.js:1530.
    async getAnchorRewardAttestation(rowChain, network, rewardType, roundReference, snapshotBlock, publisher) {
        return this.doQuery('SELECT ' + ANCHOR_REWARD_MIRROR_COLUMNS.join(', ') + ' FROM anchor_reward_attestations WHERE chain = ? AND network = ? AND reward_type = ? AND round_reference = ? AND snapshot_block = ? AND publisher = ? LIMIT 1', [rowChain, network, rewardType, roundReference, snapshotBlock, publisher]);
    },

    // Reads one row from anchor_reward_attestations.
    // Moved here from src/peers/hub_db_broadcaster.js:663.
    async getAnchorRewardAttestationsMaxId() {
        return this.doQuery('SELECT MAX(id) AS max_id FROM anchor_reward_attestations');
    },

    // Inserts or updates a row in anchor_published_archives.
    // Moved here from src/anchor/publisher.js:5646.
    async setAnchorPublishedArchive(network, batch_seq) {
        return this.doQuery('INSERT INTO anchor_published_archives (network, batch_seq) VALUES (?, ?) ON DUPLICATE KEY UPDATE intent_at = CURRENT_TIMESTAMP, sent_at = NULL, txid = NULL, settled_at = NULL', [network, batch_seq]);
    },

    // Inserts or updates a row in anchor_published_checkpoints.
    // Moved here from src/anchor/publisher.js:5567.
    async setAnchorPublishedCheckpoint(chain, network, checkpoint_seq) {
        return this.doQuery('INSERT INTO anchor_published_checkpoints (chain, network, checkpoint_seq) VALUES (?, ?, ?) ON DUPLICATE KEY UPDATE intent_at = CURRENT_TIMESTAMP, sent_at = NULL, txid = NULL, sent_doge_height = NULL, settled_at = NULL', [chain, network, checkpoint_seq]);
    },

    // Updates anchor_published_archives.
    // Moved here from src/anchor/publisher.js:5657.
    async updateAnchorPublishedArchiveByNetwork(txid, network, batch_seq) {
        return this.doQuery('UPDATE anchor_published_archives SET txid = ?, sent_at = NOW() WHERE network = ? AND batch_seq = ?', [txid, network, batch_seq]);
    },

    // Updates anchor_published_archives.
    // Moved here from src/anchor/publisher.js:5673.
    async updateAnchorPublishedArchiveByNetworkAndBatchSeq(network, batch_seq) {
        return this.doQuery('UPDATE anchor_published_archives SET settled_at = NOW() WHERE network = ? AND batch_seq = ? AND sent_at IS NOT NULL', [network, batch_seq]);
    },

    // Updates anchor_published_checkpoints.
    // Moved here from src/anchor/publisher.js:5578.
    async updateAnchorPublishedCheckpoint(txid, sentDogeHeight, chain, network, checkpoint_seq) {
        return this.doQuery('UPDATE anchor_published_checkpoints SET txid = ?, sent_doge_height = ?, sent_at = NOW(), settled_at = NULL WHERE chain = ? AND network = ? AND checkpoint_seq = ?', [txid, sentDogeHeight, chain, network, checkpoint_seq]);
    },

    // Marks every checkpoint section carried by a buried on-chain transaction as settled.
    async updateAnchorPublishedCheckpointsSettled(txid) {
        return this.doQuery(
            'UPDATE anchor_published_checkpoints SET settled_at = NOW() ' +
            'WHERE txid = ? AND sent_at IS NOT NULL AND settled_at IS NULL',
            [txid]);
    },

    // Retention sweep: deletes settled anchor_published_checkpoints markers whose intent
    // is older than the window. Moved here from src/anchor/publisher.js:5670.
    //
    // `settled_at IS NOT NULL` keeps every intent-only or unresolved row, and the cutoff
    // is DB-clock arithmetic on intent_at,
    // the column anchorIntentHolds measures, so host/DB skew never folds into the window.
    async deleteAnchorPublishedCheckpointsSettledBefore(windowSec) {
        return this.doQuery(
            'DELETE FROM anchor_published_checkpoints WHERE settled_at IS NOT NULL ' +
            'AND intent_at < DATE_SUB(NOW(), INTERVAL ? SECOND)',
            [windowSec]);
    },

    // The same retention sweep for anchor_published_archives markers.
    // Moved here from src/anchor/publisher.js:5670.
    async deleteAnchorPublishedArchivesSentBefore(windowSec) {
        return this.doQuery(
            'DELETE FROM anchor_published_archives WHERE sent_at IS NOT NULL ' +
            'AND intent_at < DATE_SUB(NOW(), INTERVAL ? SECOND)',
            [windowSec]);
    }
};
