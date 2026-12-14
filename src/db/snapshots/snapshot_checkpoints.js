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
 * XChain Hub - query methods for BTC snapshot checkpoints.
 *
 * These checkpoints are intentionally separate from state_checkpoints. They
 * track which capability snapshot heights have been committed without entering
 * the state checkpoint cadence, anchoring, mirroring, or follower read paths.
 *
 ********************************************************************/

'use strict';

const COLUMNS = [
    'chain', 'network', 'block_index', 'block_hash', 'state_root',
    'state_root_version', 'validator_signatures'
];
const RECONCILE_COLUMNS = [
    'block_index', 'block_hash', 'state_root', 'state_root_version'
];

module.exports = {
    async deleteSnapshotCheckpointsByChainAndNetwork(chain, network) {
        return this.doQuery(
            'DELETE FROM snapshot_checkpoints WHERE chain = ? AND network = ?',
            [chain, network]);
    },

    async insertSnapshotCheckpoint(cp) {
        const result = await this.doQuery(
            'INSERT IGNORE INTO snapshot_checkpoints (' + COLUMNS.join(', ') + ') VALUES (' +
            COLUMNS.map(() => '?').join(', ') + ')',
            COLUMNS.map(column => cp[column]));
        return !!(result && Number(result.affectedRows) > 0);
    },

    async getSnapshotCheckpoint(chain, network, blockIndex) {
        const rows = await this.doQuery(
            'SELECT * FROM snapshot_checkpoints ' +
            'WHERE chain = ? AND network = ? AND block_index = ? ' +
            'AND invalidated_at IS NULL LIMIT 1',
            [chain, network, blockIndex]);
        return rows && rows.length ? rows[0] : null;
    },

    // The active checkpoints at the given BTC heights in one read. active_block_index is
    // NULL once a row is invalidated, so this seeks the unique index and skips those rows.
    async listSnapshotCheckpointsAt(chain, network, blockIndexes) {
        const blocks = [...new Set((Array.isArray(blockIndexes) ? blockIndexes : [])
            .filter(block => Number.isSafeInteger(block) && block >= 0))];
        if (blocks.length === 0) return [];
        return this.doQuery(
            'SELECT ' + COLUMNS.join(', ') + ' FROM snapshot_checkpoints ' +
            'WHERE chain = ? AND network = ? AND active_block_index IN (' +
            blocks.map(() => '?').join(', ') + ') ORDER BY block_index ASC',
            [chain, network, ...blocks]);
    },

    async listActiveSnapshotCheckpoints(chain, network, options = {}) {
        const requestedLimit = Number(options.limit);
        const limit = Number.isSafeInteger(requestedLimit)
            ? Math.max(1, Math.min(100, requestedLimit))
            : 100;
        const where = ['chain = ?', 'network = ?', 'invalidated_at IS NULL'];
        const args = [chain, network];
        if (Number.isSafeInteger(options.minBlockIndex) && options.minBlockIndex >= 0) {
            where.push('block_index >= ?');
            args.push(options.minBlockIndex);
        }
        if (Number.isSafeInteger(options.maxBlockIndex) && options.maxBlockIndex >= 0) {
            where.push('block_index <= ?');
            args.push(options.maxBlockIndex);
        }
        if (Number.isSafeInteger(options.beforeBlockIndex) && options.beforeBlockIndex > 0) {
            where.push('block_index < ?');
            args.push(options.beforeBlockIndex);
        }
        args.push(limit);
        return this.doQuery(
            'SELECT ' + RECONCILE_COLUMNS.join(', ') + ' FROM snapshot_checkpoints WHERE ' +
            where.join(' AND ') + ' ORDER BY block_index DESC LIMIT ?', args);
    },

    async invalidateSnapshotCheckpoint(chain, network, blockIndex, blockHash) {
        const result = await this.doQuery(
            'UPDATE snapshot_checkpoints SET invalidated_at = CURRENT_TIMESTAMP ' +
            'WHERE chain = ? AND network = ? AND block_index = ? AND block_hash = ? ' +
            'AND invalidated_at IS NULL',
            [chain, network, blockIndex, blockHash]);
        return !!(result && Number(result.affectedRows) > 0);
    },

    async listUncheckpointedSnapshotBlocks(network, fromSnapshotBlock, burial, limit) {
        const requestedLimit = Number(limit);
        const cappedLimit = Number.isFinite(requestedLimit)
            ? Math.max(1, Math.min(100, Math.trunc(requestedLimit)))
            : 100;
        return this.doQuery(
            'SELECT DISTINCT cs.snapshot_block FROM capability_snapshots cs ' +
            'INNER JOIN configs network_scope ON network_scope.network = ? ' +
            "AND network_scope.module = 'chain_tips' AND network_scope.param_name = 'chain_id' " +
            "AND LOWER(network_scope.coin) IN ('bitcoin', 'btc') " +
            'AND network_scope.param_value = cs.btc_chain_id ' +
            'WHERE cs.snapshot_block >= ? AND NOT EXISTS (' +
            'SELECT 1 FROM snapshot_checkpoints sc WHERE sc.chain = ? AND sc.network = ? ' +
            'AND sc.block_index = cs.snapshot_block - ? AND sc.invalidated_at IS NULL) ' +
            'ORDER BY cs.snapshot_block ASC LIMIT ?',
            [network, fromSnapshotBlock, 'BTC', network, burial, cappedLimit]);
    }
};
