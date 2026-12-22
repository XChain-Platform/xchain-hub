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
 * XChain Hub - query methods for the form-2 archive root-row store.
 *
 * Owns anchor_root_batches and anchor_root_rows: the exact signed body and its
 * leaves, stored at propose, sign or peer fetch, and the id-paged hub-DB mirror
 * feed of anchored batches. src/db/index.js installs every method below on
 * Database.prototype.
 *
 * The mirror pages both tables by id and serves only anchored batches. A batch is
 * stored before it is anchored, so its first ids are not in anchoring order; a
 * mirror that paged past a later batch would never be served an earlier one that
 * anchors afterwards. The anchored transition therefore re-issues the batch row
 * and its leaves under fresh ids in one transaction, so a served id is always
 * issued after every id served before it.
 *
 ********************************************************************/

'use strict';

// The columns a hub-DB mirror receives, shared by the REST snapshot pages and the live
// stream's read-back so a reconnecting mirror and a streaming mirror hold the same row.
const ROOT_BATCH_MIRROR_COLUMNS = [
    'id', 'network', 'row_root', 'author', 'batch_seq', 'row_count', 'match_count',
    'body_json', 'status', 'anchor_txid', 'doge_block', 'created_at', 'updated_at'
];
const ROOT_ROW_MIRROR_COLUMNS = [
    'id', 'network', 'row_root', 'leaf_index', 'kind', 'row_key', 'row_json', 'leaf_hash'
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

const ROOT_BATCH_LOCK =
    'SELECT author, batch_seq, row_count, match_count, body_json, status, anchor_txid, doge_block ' +
    'FROM anchor_root_batches WHERE network = ? AND row_root = ? FOR UPDATE';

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

// Drops a not-yet-anchored batch and its leaves so the anchored copy is written under
// fresh ids. Leaves go first so no leaf is ever held without its batch.
async function dropUnanchoredRootBatch(conn, network, rowRoot) {
    await conn.query('DELETE FROM anchor_root_rows WHERE network = ? AND row_root = ?', [network, rowRoot]);
    await conn.query("DELETE FROM anchor_root_batches WHERE network = ? AND row_root = ? AND status <> 'anchored'",
        [network, rowRoot]);
}

function storedRowsAsLeaves(network, rowRoot, rows) {
    return rows.map(row => ({ network, rowRoot, leafIndex: Number(row.leaf_index), kind: row.kind,
        rowKey: row.row_key, rowJson: row.row_json, leafHash: row.leaf_hash }));
}

const ANCHORED_ROW_JOIN =
    'FROM anchor_root_rows r JOIN anchor_root_batches b ON b.network = r.network AND b.row_root = r.row_root ' +
    "WHERE b.status = 'anchored'";

module.exports = {
    // Stores a root batch and all of its leaf rows atomically. A duplicate content address
    // can advance status but cannot replace its immutable body or rows. Resolves
    // { anchored } true when this call is the batch's anchored transition.
    async createAnchorRootBatch(batch, rows) {
        if (!Array.isArray(rows) || rows.length === 0)
            throw new Error('createAnchorRootBatch requires at least one row');
        return this.withTransaction(async conn => {
            const held = await conn.query(ROOT_BATCH_LOCK, [batch.network, batch.rowRoot]);
            const prior = held && held[0] ? String(held[0].status) : null;
            const anchoring = batch.status === 'anchored' && prior !== 'anchored';
            if (anchoring && prior !== null) await dropUnanchoredRootBatch(conn, batch.network, batch.rowRoot);
            await conn.query(ROOT_BATCH_UPSERT, rootBatchArgs(batch));
            const insert = rootRowsInsert(rows);
            await conn.query(insert.sql, insert.args);
            return { anchored: anchoring };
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
    // The first anchoring re-issues the batch and its leaves under fresh ids (see the
    // header). Resolves { anchored, changed }: anchored when this call made the
    // transition, changed when an already-anchored batch took a new txid or DOGE block.
    async updateAnchorRootBatchAnchored(network, rowRoot, anchorTxid, dogeBlock) {
        return this.withTransaction(async conn => {
            const held = await conn.query(ROOT_BATCH_LOCK, [network, rowRoot]);
            const batch = held && held[0];
            if (!batch) return { anchored: false, changed: false };
            if (String(batch.status) === 'anchored') {
                const changed = String(batch.anchor_txid || '') !== String(anchorTxid || '') ||
                    (dogeBlock != null && String(batch.doge_block) !== String(dogeBlock));
                if (changed) await conn.query(
                    'UPDATE anchor_root_batches SET anchor_txid = ?, doge_block = COALESCE(?, doge_block) ' +
                    'WHERE network = ? AND row_root = ?', [anchorTxid, dogeBlock, network, rowRoot]);
                return { anchored: false, changed };
            }
            const rows = await conn.query(
                'SELECT leaf_index, kind, row_key, row_json, leaf_hash FROM anchor_root_rows ' +
                'WHERE network = ? AND row_root = ? ORDER BY leaf_index ASC', [network, rowRoot]);
            await dropUnanchoredRootBatch(conn, network, rowRoot);
            await conn.query(ROOT_BATCH_UPSERT, rootBatchArgs({
                network, rowRoot, author: batch.author, batchSeq: batch.batch_seq,
                rowCount: batch.row_count, matchCount: batch.match_count, bodyJson: batch.body_json,
                status: 'anchored', anchorTxid, dogeBlock }));
            if (rows && rows.length) {
                const insert = rootRowsInsert(storedRowsAsLeaves(network, rowRoot, rows));
                await conn.query(insert.sql, insert.args);
            }
            return { anchored: true, changed: true };
        });
    },

    // Abandon only an unanchored proposal. Signed and anchored copies remain durable.
    async updateAnchorRootBatchAbandoned(network, rowRoot) {
        return this.doQuery(
            "UPDATE anchor_root_batches SET status = 'abandoned' WHERE network = ? AND row_root = ? " +
            "AND status = 'proposed'",
            [network, rowRoot]);
    },

    // Mirror snapshot page: anchored batches above the since_id cursor.
    async findAnchorRootBatchesAnchored(since, limit) {
        return this.doQuery(
            'SELECT ' + ROOT_BATCH_MIRROR_COLUMNS.join(', ') + ' FROM anchor_root_batches ' +
            "WHERE id > ? AND status = 'anchored' ORDER BY id ASC LIMIT ?",
            [since, limit]);
    },

    // Mirror snapshot page: leaves of anchored batches above the since_id cursor.
    async findAnchorRootRowsAnchored(since, limit) {
        return this.doQuery(
            'SELECT ' + ROOT_ROW_MIRROR_COLUMNS.map(c => 'r.' + c).join(', ') + ' ' + ANCHORED_ROW_JOIN +
            ' AND r.id > ? ORDER BY r.id ASC LIMIT ?',
            [since, limit]);
    },

    // The live stream's read-back of one anchored batch, in the snapshot page's columns.
    async getAnchorRootBatchAnchored(network, rowRoot) {
        return this.doQuery(
            'SELECT ' + ROOT_BATCH_MIRROR_COLUMNS.join(', ') + ' FROM anchor_root_batches ' +
            "WHERE network = ? AND row_root = ? AND status = 'anchored' LIMIT 1",
            [network, rowRoot]);
    },

    // The live stream's read-back of one anchored batch's leaves, in leaf order.
    async findAnchorRootRowsAnchoredByRoot(network, rowRoot) {
        return this.doQuery(
            'SELECT ' + ROOT_ROW_MIRROR_COLUMNS.map(c => 'r.' + c).join(', ') + ' ' + ANCHORED_ROW_JOIN +
            ' AND r.network = ? AND r.row_root = ? ORDER BY r.leaf_index ASC',
            [network, rowRoot]);
    },

    // Ready-frame ceilings: the highest id each snapshot page can serve. Filtered like
    // the pages, so the advertised ceiling is one the feed actually reaches.
    async getAnchorRootBatchesMaxAnchoredId() {
        return this.doQuery("SELECT MAX(id) AS max_id FROM anchor_root_batches WHERE status = 'anchored'");
    },

    async getAnchorRootRowsMaxAnchoredId() {
        return this.doQuery('SELECT MAX(r.id) AS max_id ' + ANCHORED_ROW_JOIN);
    },
};
