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
const ROOT_BATCH_RECOVERY_COLUMNS = [
    'id', 'network', 'row_root', 'author', 'batch_seq', 'row_count', 'match_count',
    'status', 'anchor_txid', 'doge_block', 'created_at', 'updated_at',
    'chain', 'block_index', 'checkpoint_seq'
];
const ROOT_ROW_MIRROR_COLUMNS = [
    'id', 'network', 'row_root', 'leaf_index', 'kind', 'row_key', 'row_json', 'leaf_hash'
];

const ROOT_BATCH_UPSERT =
    'INSERT INTO anchor_root_batches (network, chain, block_index, checkpoint_seq, row_root, author, ' +
    'batch_seq, row_count, match_count, body_json, status, anchor_txid, doge_block) ' +
    'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ' +
    'ON DUPLICATE KEY UPDATE ' +
    "status = CASE WHEN status = 'anchored' THEN status WHEN VALUES(status) = 'anchored' THEN 'anchored' " +
    "WHEN status = 'signed' AND VALUES(status) IN ('proposed', 'abandoned') THEN status ELSE VALUES(status) END, " +
    "author = CASE WHEN VALUES(status) = 'anchored' THEN VALUES(author) ELSE author END, " +
    "batch_seq = CASE WHEN VALUES(status) = 'anchored' THEN VALUES(batch_seq) ELSE batch_seq END, " +
    'chain = COALESCE(chain, VALUES(chain)), ' +
    'block_index = COALESCE(block_index, VALUES(block_index)), ' +
    'checkpoint_seq = COALESCE(checkpoint_seq, VALUES(checkpoint_seq)), ' +
    'anchor_txid = COALESCE(VALUES(anchor_txid), anchor_txid), ' +
    'doge_block = COALESCE(VALUES(doge_block), doge_block)';

const ROOT_BATCH_LOCK =
    'SELECT author, batch_seq, row_count, match_count, body_json, status, anchor_txid, doge_block, ' +
    'chain, block_index, checkpoint_seq ' +
    'FROM anchor_root_batches WHERE network = ? AND row_root = ? FOR UPDATE';

function rootBatchArgs(batch) {
    return [batch.network, batch.chain || null,
        batch.blockIndex == null ? null : batch.blockIndex,
        batch.checkpointSeq == null ? null : batch.checkpointSeq,
        batch.rowRoot, batch.author, batch.batchSeq, batch.rowCount,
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

async function storeAnchorRootBatch(conn, batch, rows) {
    const held = await conn.query(ROOT_BATCH_LOCK, [batch.network, batch.rowRoot]);
    const prior = held && held[0] ? String(held[0].status) : null;
    const anchoring = batch.status === 'anchored' && prior !== 'anchored';
    if (anchoring && prior !== null) await dropUnanchoredRootBatch(conn, batch.network, batch.rowRoot);
    await conn.query(ROOT_BATCH_UPSERT, rootBatchArgs(batch));
    const insert = rootRowsInsert(rows);
    await conn.query(insert.sql, insert.args);
    return { anchored: anchoring };
}

const ANCHORED_ROW_JOIN =
    'FROM anchor_root_rows r JOIN anchor_root_batches b ON b.network = r.network AND b.row_root = r.row_root ' +
    "WHERE b.status = 'anchored'";

const bulkBackfillMethods = require('./anchor_root/bulk_backfill.js');

module.exports = {
    ...bulkBackfillMethods,

    // Stores a root batch and all of its leaf rows atomically. A duplicate content address
    // can advance status but cannot replace its immutable body or rows. Resolves
    // { anchored } true when this call is the batch's anchored transition.
    async createAnchorRootBatch(batch, rows) {
        if (!Array.isArray(rows) || rows.length === 0)
            throw new Error('createAnchorRootBatch requires at least one row');
        return this.withTransaction(conn => storeAnchorRootBatch(conn, batch, rows));
    },

    // Root settlement is indivisible: source stamps cannot become visible unless the
    // anchored batch and its leaves commit in the same transaction.
    async settleAnchorRootBatch(batch, rows, backfill) {
        if (!Array.isArray(rows) || rows.length === 0)
            throw new Error('settleAnchorRootBatch requires at least one row');
        const columnTypes = await this.getAnchorRootBulkColumnTypes();
        return this.withTransaction(async conn => {
            await this.updateAnchorRootBatchRows(backfill.batchSeq, backfill.txid,
                backfill.ids, conn, columnTypes);
            return storeAnchorRootBatch(conn, batch, rows);
        });
    },

    // The batch metadata and exact body used by peer fetches.
    async getAnchorRootBatch(network, rowRoot) {
        return this.doQuery(
            'SELECT network, row_root, author, batch_seq, row_count, match_count, body_json, status, ' +
            'anchor_txid, doge_block, chain, block_index, checkpoint_seq ' +
            'FROM anchor_root_batches WHERE network = ? AND row_root = ? LIMIT 1',
            [network, rowRoot]);
    },

    // Metadata-only admission read. A reconnect can announce many compact roots, so
    // authenticating their durable identities must not pull an 8 MiB body per frame.
    async getAnchorRootBatchMetadata(network, rowRoot) {
        return this.doQuery(
            'SELECT ' + ROOT_BATCH_RECOVERY_COLUMNS.join(', ') + ' FROM anchor_root_batches ' +
            'WHERE network = ? AND row_root = ? LIMIT 1', [network, rowRoot]);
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
                status: 'anchored', anchorTxid, dogeBlock, chain: batch.chain,
                blockIndex: batch.block_index, checkpointSeq: batch.checkpoint_seq }));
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

    // Durable roots this author anchored, replayed oldest first so a follower that missed
    // more than one settlement signal can converge without depending on the latest root.
    async findAnchorRootBatchesAnchoredByAuthor(network, author, limit = 256) {
        return this.doQuery(
            'SELECT ' + ROOT_BATCH_MIRROR_COLUMNS.join(', ') + ' FROM anchor_root_batches ' +
            "WHERE network = ? AND author = ? AND status = 'anchored' AND anchor_txid IS NOT NULL " +
            'ORDER BY batch_seq ASC, id ASC LIMIT ?', [network, author, limit]);
    },

    // A peer advertises the highest sequence it has settled for each author. Replay only
    // the bounded suffix above that floor and never read the large body_json column.
    async findAnchorRootBatchesAnchoredByAuthorAfter(network, author, afterBatchSeq, limit = 32) {
        return this.doQuery(
            'SELECT ' + ROOT_BATCH_RECOVERY_COLUMNS.join(', ') + ' FROM anchor_root_batches ' +
            "WHERE network = ? AND author = ? AND status = 'anchored' AND anchor_txid IS NOT NULL AND batch_seq > ? " +
            'ORDER BY batch_seq ASC, id ASC LIMIT ?', [network, author, afterBatchSeq, limit]);
    },

    // Compact heartbeat state, bounded by the federation author set rather than rows.
    async findAnchorRootSettledSeqs(network) {
        return this.doQuery(
            "SELECT author, MAX(batch_seq) AS batch_seq FROM anchor_root_batches " +
            "WHERE network = ? AND status = 'anchored' GROUP BY author ORDER BY author ASC", [network]);
    },

    // Latest durable root this author anchored, retained for callers outside replay.
    async findLatestAnchorRootBatchAnchoredByAuthor(network, author) {
        return this.doQuery(
            'SELECT ' + ROOT_BATCH_MIRROR_COLUMNS.join(', ') + ' FROM anchor_root_batches ' +
            "WHERE network = ? AND author = ? AND status = 'anchored' AND anchor_txid IS NOT NULL " +
            'ORDER BY updated_at DESC, id DESC LIMIT 1', [network, author]);
    },

    // Metadata-only page of the durable follower recovery queue. The caller rotates the
    // id cursor and reads body_json only after the cheap on-chain identity check succeeds.
    async findSignedAnchorRootBatches(network, limit = 4, afterId = 0) {
        return this.doQuery(
            'SELECT ' + ROOT_BATCH_RECOVERY_COLUMNS.join(', ') + ' FROM anchor_root_batches ' +
            "WHERE network = ? AND status = 'signed' AND id > ? ORDER BY id ASC LIMIT ?",
            [network, afterId, limit]);
    },

    async findAnchorRootBatchesBySeq(network, batchSeq) {
        return this.doQuery(
            'SELECT ' + ROOT_BATCH_RECOVERY_COLUMNS.join(', ') + ' FROM anchor_root_batches ' +
            "FORCE INDEX (idx_anchor_root_network_seq) WHERE network = ? AND batch_seq = ? " +
            "AND status IN ('anchored', 'signed')",
            [network, batchSeq]);
    },

    // The first body proposed by this publisher owns the sequence until it anchors.
    // Keep the body in this narrow read so retries never rebuild from a changed pending set.
    async findReusableAnchorRootBatchBySeq(network, batchSeq, author) {
        return this.doQuery(
            'SELECT ' + ROOT_BATCH_RECOVERY_COLUMNS.join(', ') + ', body_json FROM anchor_root_batches ' +
            'FORCE INDEX (idx_anchor_root_network_seq) WHERE network = ? AND batch_seq = ? ' +
            "AND (status = 'signed' OR (author = ? AND status = 'proposed')) " +
            "ORDER BY FIELD(status, 'signed', 'proposed'), id ASC LIMIT 1",
            [network, batchSeq, author]);
    },

    // Older signed rows predate the checkpoint identity columns. Probe recent local
    // wrapper candidates one per reconciliation pass until the indexer binds one to
    // the stored row root. Both shapes follow idx_sc_network_created without sorting.
    async findAnchorRootCheckpointCandidates(network, createdAt, offset = 0) {
        const columns = 'SELECT id, chain, network, block_index, checkpoint_seq, snapshot_block, created_at ' +
            'FROM state_checkpoints FORCE INDEX (idx_sc_network_created) WHERE network = ? ';
        if(createdAt) return this.doQuery(
            columns + 'AND created_at <= ? ORDER BY created_at DESC, id DESC LIMIT ?, 1',
            [network, createdAt, offset]);
        return this.doQuery(columns + 'ORDER BY created_at DESC, id DESC LIMIT ?, 1',
            [network, offset]);
    },

    // Local checkpoint identities are the durable index for independent root discovery.
    // The publisher resolves each row through the DOGE indexer, one bounded call per
    // discovery step, so settlement does not depend on an author's replay arriving.
    async findAnchorRootDiscoveryCheckpoints(network, beforeId, limit = 1) {
        return this.doQuery(
            'SELECT id, chain, network, block_index, checkpoint_seq, snapshot_block, anchor_txid ' +
            'FROM state_checkpoints FORCE INDEX (PRIMARY) WHERE network = ? AND id < ? ' +
            'AND supersedes_from IS NULL ORDER BY id DESC LIMIT ?',
            [network, beforeId, limit]);
    },

    async updateAnchorRootBatchCheckpointIdentity(network, rowRoot, cp) {
        return this.doQuery(
            'UPDATE anchor_root_batches SET chain = ?, block_index = ?, checkpoint_seq = ? ' +
            'WHERE network = ? AND row_root = ? AND chain IS NULL AND block_index IS NULL ' +
            'AND checkpoint_seq IS NULL',
            [cp.chain, cp.block_index, cp.checkpoint_seq, network, rowRoot]);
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
