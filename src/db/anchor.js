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
 * Owns the ANCHOR marker and reward-attestation tables; the root-row store is
 * src/db/anchor_root.js.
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

// Every table whose rows the archive back-fill stamps with a batch number.
const ARCHIVED_ROW_TABLES = ['cross_chain_matches', 'cross_chain_calls', 'validator_rewards',
    'bridge_transfers', 'policy_snapshots', 'list_snapshots', 'state_checkpoints',
    'price_snapshots', 'archive_price_tombstones'];
const ARCHIVED_IN_BATCH_SQL = 'SELECT 1 AS archived_in_batch FROM DUAL WHERE ' + ARCHIVED_ROW_TABLES
    .map(table => 'EXISTS (SELECT 1 FROM ' + table + ' WHERE batch_seq = ?)').join(' OR ');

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

    // Latest bundle this hub sent, reconstructed from its durable publish marker and
    // every checkpoint section stamped by the same transaction. The scalar marker
    // lookup uses idx_apc_network_sent; the outer ref lookup uses
    // idx_sc_network_anchor and cannot multiply sections through a marker join.
    async findLatestOwnAnchorBundleSections(network) {
        return this.doQuery(
            'SELECT sc.chain, sc.network, sc.block_index, sc.checkpoint_seq, sc.snapshot_block, ' +
            'sc.anchor_txid AS txid FROM state_checkpoints sc FORCE INDEX (idx_sc_network_anchor) ' +
            'WHERE sc.network = ? AND sc.anchor_txid = (SELECT CONVERT(txid USING utf8) COLLATE utf8_general_ci ' +
            'FROM anchor_published_checkpoints WHERE network = ? AND txid IS NOT NULL AND sent_at IS NOT NULL ' +
            'ORDER BY sent_at DESC LIMIT 1) ' +
            'ORDER BY sc.chain ASC, sc.checkpoint_seq ASC', [network, network]);
    },

    // One read supplies every wrapper candidate for a bounded reconnect replay. The
    // idx_sc_network_anchor supplies txid and chain order; the caller applies the same
    // BTC-first choice as the live root round per transaction without a SQL filesort.
    async findAnchorWrapperCheckpointsByTxids(network, anchorTxids) {
        const txids = [...new Set((anchorTxids || []).map(String).filter(Boolean))];
        if(txids.length === 0) return [];
        const placeholders = txids.map(() => '?').join(', ');
        return this.doQuery(
            'SELECT anchor_txid, chain, network, block_index, checkpoint_seq, snapshot_block ' +
            'FROM state_checkpoints FORCE INDEX (idx_sc_network_anchor) ' +
            'WHERE network = ? AND anchor_txid IN (' + placeholders + ') ' +
            'ORDER BY anchor_txid ASC, chain ASC',
            [network, ...txids]);
    },

    // Reads rows from anchor_reward_attestations.
    // Moved here from src/api.js:2248.
    async findAnchorRewardAttestations(since, limit) {
        return this.doQuery('SELECT ' + ANCHOR_REWARD_MIRROR_COLUMNS.join(', ') + ' FROM anchor_reward_attestations WHERE id > ? ORDER BY id ASC LIMIT ?', [since, limit]);
    },

    // Reads one row from anchor_published_archives.
    // Moved here from src/anchor/publisher.js:5634.
    async getAnchorPublishedArchive(network) {
        return this.doQuery(
            'SELECT network, batch_seq, txid, intent_at, sent_at, resume_json, send_json, search_json, record_at, ' +
            'backfilled_at, finalized_at, rewarded_at FROM anchor_published_archives ' +
            'WHERE network = ? AND settled_at IS NULL ORDER BY intent_at DESC LIMIT 1', [network]);
    },

    async findAnchorPublishedArchiveBySeq(network, batchSeq) {
        return this.doQuery(
            'SELECT batch_seq, txid, sent_at, settled_at FROM anchor_published_archives ' +
            'WHERE network = ? AND batch_seq = ? LIMIT 1', [network, batchSeq]);
    },

    async getAnchorPublishedArchiveMaxSeq(network) {
        return this.doQuery(
            'SELECT MAX(batch_seq) AS max_seq FROM anchor_published_archives WHERE network = ?',
            [network]);
    },

    // One row while any archived row still carries this batch number, else none.
    async hasRowsArchivedInBatch(batchSeq) {
        const rows = await this.doQuery(ARCHIVED_IN_BATCH_SQL, ARCHIVED_ROW_TABLES.map(() => batchSeq));
        return !!(rows && rows.length > 0);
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
    async setAnchorPublishedArchive(network, batch_seq, resumeJson, sendJson = null) {
        return this.doQuery(
            'INSERT INTO anchor_published_archives (network, batch_seq, resume_json, send_json, record_at) ' +
            'VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP) ' +
            'ON DUPLICATE KEY UPDATE intent_at = IF(sent_at IS NULL, CURRENT_TIMESTAMP, intent_at), ' +
            'txid = IF(sent_at IS NULL, NULL, txid), settled_at = IF(sent_at IS NULL, NULL, settled_at), ' +
            'backfilled_at = IF(sent_at IS NULL, NULL, backfilled_at), ' +
            'finalized_at = IF(sent_at IS NULL, NULL, finalized_at), ' +
            'rewarded_at = IF(sent_at IS NULL, NULL, rewarded_at), ' +
            'send_json = IF(sent_at IS NULL, VALUES(send_json), send_json), ' +
            'search_json = IF(sent_at IS NULL, NULL, search_json), ' +
            'record_at = IF(sent_at IS NULL, CURRENT_TIMESTAMP, record_at), ' +
            'resume_json = IF(sent_at IS NULL, VALUES(resume_json), resume_json)',
            [network, batch_seq, resumeJson, sendJson]);
    },

    async setAnchorPublishedArchiveForRegtestOverride(network, batchSeq, resumeJson, sendJson = null) {
        return this.doQuery(
            'INSERT INTO anchor_published_archives (network, batch_seq, resume_json, send_json, record_at) ' +
            'VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP) ' +
            'ON DUPLICATE KEY UPDATE intent_at = CURRENT_TIMESTAMP, record_at = CURRENT_TIMESTAMP, search_json = NULL, sent_at = NULL, txid = NULL, ' +
            'settled_at = NULL, backfilled_at = NULL, finalized_at = NULL, rewarded_at = NULL, ' +
            'send_json = VALUES(send_json), resume_json = VALUES(resume_json)',
            [network, batchSeq, resumeJson, sendJson]);
    },

    // Saves the signed transactions of an open archive intent, before they are sent.
    async updateAnchorPublishedArchiveSend(sendJson, network, batchSeq) {
        return this.doQuery(
            'UPDATE anchor_published_archives SET send_json = ? ' +
            'WHERE network = ? AND batch_seq = ? AND settled_at IS NULL', [sendJson, network, batchSeq]);
    },

    // Saves how the search for an open archive intent's head stands.
    async updateAnchorPublishedArchiveSearch(searchJson, network, batchSeq) {
        return this.doQuery(
            'UPDATE anchor_published_archives SET search_json = ? ' +
            'WHERE network = ? AND batch_seq = ? AND settled_at IS NULL', [searchJson, network, batchSeq]);
    },

    // Drops the saved record of an open archive intent and keeps the row.
    async clearAnchorPublishedArchiveRecord(network, batchSeq) {
        return this.doQuery(
            'UPDATE anchor_published_archives SET resume_json = NULL, send_json = NULL, search_json = NULL, ' +
            'record_at = NULL, backfilled_at = NULL, finalized_at = NULL, rewarded_at = NULL ' +
            'WHERE network = ? AND batch_seq = ? AND settled_at IS NULL', [network, batchSeq]);
    },

    // Closes open archive intents below a batch number that name no transaction and no content.
    async closeOlderUnnamedAnchorPublishedArchives(network, batchSeq) {
        return this.doQuery(
            'UPDATE anchor_published_archives SET settled_at = NOW() ' +
            'WHERE network = ? AND batch_seq < ? AND settled_at IS NULL AND txid IS NULL AND sent_at IS NULL ' +
            'AND resume_json IS NULL AND send_json IS NULL', [network, batchSeq]);
    },

    // Closes an archive intent whose head is accounted for, whatever stages it reached.
    async closeAnchorPublishedArchive(network, batchSeq) {
        return this.doQuery(
            'UPDATE anchor_published_archives SET settled_at = NOW() ' +
            'WHERE network = ? AND batch_seq = ? AND settled_at IS NULL', [network, batchSeq]);
    },

    // Settles a folded archive, which keeps no completion stages.
    async settleSentAnchorPublishedArchive(network, batchSeq) {
        return this.doQuery(
            'UPDATE anchor_published_archives SET settled_at = NOW() ' +
            'WHERE network = ? AND batch_seq = ? AND sent_at IS NOT NULL', [network, batchSeq]);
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
        return this.doQuery(
            'UPDATE anchor_published_archives SET settled_at = NOW() WHERE network = ? AND batch_seq = ? ' +
            'AND sent_at IS NOT NULL AND backfilled_at IS NOT NULL AND finalized_at IS NOT NULL ' +
            'AND rewarded_at IS NOT NULL', [network, batch_seq]);
    },

    async updateAnchorPublishedArchiveBackfilled(network, batchSeq) {
        return this.doQuery(
            'UPDATE anchor_published_archives SET backfilled_at = NOW() ' +
            'WHERE network = ? AND batch_seq = ? AND sent_at IS NOT NULL', [network, batchSeq]);
    },

    async updateAnchorPublishedArchiveFinalized(network, batchSeq) {
        return this.doQuery(
            'UPDATE anchor_published_archives SET finalized_at = NOW() ' +
            'WHERE network = ? AND batch_seq = ? AND sent_at IS NOT NULL AND backfilled_at IS NOT NULL',
            [network, batchSeq]);
    },

    async updateAnchorPublishedArchiveRewarded(network, batchSeq) {
        return this.doQuery(
            'UPDATE anchor_published_archives SET rewarded_at = NOW() ' +
            'WHERE network = ? AND batch_seq = ? AND sent_at IS NOT NULL ' +
            'AND backfilled_at IS NOT NULL AND finalized_at IS NOT NULL', [network, batchSeq]);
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
            'DELETE FROM anchor_published_archives WHERE settled_at IS NOT NULL ' +
            'AND intent_at < DATE_SUB(NOW(), INTERVAL ? SECOND)',
            [windowSec]);
    }
};
