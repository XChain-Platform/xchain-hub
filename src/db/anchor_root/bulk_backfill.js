/*********************************************************************
 * Copyright © 2025-2026 Dankest, LLC
 * SPDX-License-Identifier: AGPL-3.0-or-later
 * XChain Hub - fixed-query root archive backfill
 ********************************************************************/

'use strict';

const ROOT_BACKFILL_COLLATION_SQL =
    'SELECT TABLE_NAME AS table_name, COLUMN_NAME AS column_name, ' +
    'CHARACTER_SET_NAME AS character_set_name, COLLATION_NAME AS collation_name ' +
    'FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN (' +
    "'cross_chain_matches','cross_chain_calls','validator_rewards','bridge_transfers'," +
    "'policy_snapshots','state_checkpoints','price_snapshots','archive_price_tombstones'," +
    "'list_snapshots')";

const ROOT_BACKFILL_COLUMNS = [
    ['cross_chain_matches', 'match_id'], ['cross_chain_matches', 'status'],
    ['cross_chain_calls', 'call_id'], ['cross_chain_calls', 'phase'], ['cross_chain_calls', 'status'],
    ['validator_rewards', 'reward_type'], ['validator_rewards', 'validator_pubkey'],
    ['bridge_transfers', 'transfer_id'], ['bridge_transfers', 'status'],
    ['policy_snapshots', 'snapshot_id'],
    ['state_checkpoints', 'chain'], ['state_checkpoints', 'network'],
    ['price_snapshots', 'coin_pair'], ['price_snapshots', 'status'],
    ['price_snapshots', 'consensus_proof'],
    ['archive_price_tombstones', 'coin_pair'],
    ['list_snapshots', 'snapshot_id']
];
const rootBackfillCollationCache = new WeakMap();

function sqlIdentifier(value, label) {
    const identifier = String(value || '');
    if (!/^[a-z0-9_]+$/i.test(identifier))
        throw new Error('Invalid root backfill ' + label + ': ' + identifier);
    return identifier;
}

function rootBackfillColumnTypes(rows) {
    const discovered = new Map();
    for (const row of rows || []) {
        if (!row.character_set_name || !row.collation_name) continue;
        discovered.set(String(row.table_name) + '.' + String(row.column_name),
            'CHARACTER SET ' + sqlIdentifier(row.character_set_name, 'character set') +
            ' COLLATE ' + sqlIdentifier(row.collation_name, 'collation'));
    }
    const types = {};
    for (const [table, column] of ROOT_BACKFILL_COLUMNS) {
        const key = table + '.' + column;
        if (!discovered.has(key)) throw new Error('Missing root backfill collation for ' + key);
        types[key] = discovered.get(key);
    }
    return types;
}

function primaryQueries(batchSeq, txid, ids, type, json){
    return [
        ['UPDATE cross_chain_matches m FORCE INDEX (match_id) JOIN JSON_TABLE(?, \'$[*]\' COLUMNS (' +
         'match_id VARCHAR(255) ' + type('cross_chain_matches', 'match_id') + ' PATH \'$.match_id\', ' +
         'row_status VARCHAR(32) ' + type('cross_chain_matches', 'status') + ' PATH \'$.status\')) j ' +
         'ON j.match_id = m.match_id ' +
         'SET m.batch_seq = ?, m.archived_status = j.row_status, ' +
         'm.anchor_txid = COALESCE(?, m.anchor_txid) WHERE m.batch_seq IS NULL OR m.archived_status <> m.status',
         [json(ids.matches), batchSeq, txid]],
        ['UPDATE cross_chain_calls c FORCE INDEX (call_phase) JOIN JSON_TABLE(?, \'$[*]\' COLUMNS (' +
         'call_id VARCHAR(255) ' + type('cross_chain_calls', 'call_id') + ' PATH \'$.call_id\', ' +
         'phase VARCHAR(32) ' + type('cross_chain_calls', 'phase') + ' PATH \'$.phase\', ' +
         'row_status VARCHAR(32) ' + type('cross_chain_calls', 'status') + ' PATH \'$.status\')) j ' +
         'ON j.call_id = c.call_id AND j.phase = c.phase ' +
         'SET c.batch_seq = ?, c.archived_status = j.row_status, c.anchor_txid = COALESCE(?, c.anchor_txid) ' +
         'WHERE c.batch_seq IS NULL OR c.archived_status <> c.status', [json(ids.calls), batchSeq, txid]],
        ['UPDATE validator_rewards r FORCE INDEX (uq_reward) JOIN JSON_TABLE(?, \'$[*]\' COLUMNS (' +
         'reward_type VARCHAR(64) ' + type('validator_rewards', 'reward_type') + ' PATH \'$.reward_type\', ' +
         'round_number DECIMAL(20,0) PATH \'$.round_number\', ' +
         'validator_pubkey VARCHAR(128) ' + type('validator_rewards', 'validator_pubkey') +
         ' PATH \'$.validator_pubkey\', ' +
         'round_qualifier DECIMAL(20,0) PATH \'$.round_qualifier\', ' +
         'has_qualifier INT PATH \'$.has_qualifier\')) j ' +
         'ON j.reward_type = r.reward_type AND j.round_number = r.round_number ' +
         'AND j.validator_pubkey = r.validator_pubkey AND ' +
         '(j.has_qualifier = 0 OR r.round_qualifier <=> j.round_qualifier) ' +
         'SET r.batch_seq = ? WHERE r.batch_seq IS NULL', [json(ids.rewards), batchSeq]],
        ['UPDATE bridge_transfers b FORCE INDEX (transfer_id) JOIN JSON_TABLE(?, \'$[*]\' COLUMNS (' +
         'transfer_id VARCHAR(255) ' + type('bridge_transfers', 'transfer_id') + ' PATH \'$.transfer_id\', ' +
         'row_status VARCHAR(32) ' + type('bridge_transfers', 'status') + ' PATH \'$.status\')) j ' +
         'ON j.transfer_id = b.transfer_id ' +
         'SET b.batch_seq = ?, b.archived_status = j.row_status, ' +
         'b.anchor_txid = COALESCE(?, b.anchor_txid) WHERE b.batch_seq IS NULL OR b.archived_status <> b.status',
         [json(ids.bridges), batchSeq, txid]],
        ['UPDATE policy_snapshots p FORCE INDEX (snapshot_id) JOIN JSON_TABLE(?, \'$[*]\' COLUMNS (' +
         'snapshot_id VARCHAR(255) ' + type('policy_snapshots', 'snapshot_id') + ' PATH \'$.snapshot_id\')) j ' +
         'ON j.snapshot_id = p.snapshot_id ' +
         'SET p.batch_seq = ?, p.anchor_txid = COALESCE(?, p.anchor_txid) WHERE p.batch_seq IS NULL',
         [json(ids.policies), batchSeq, txid]]
    ];
}

function consensusQueries(batchSeq, txid, ids, type, json){
    return [
        ['UPDATE state_checkpoints s FORCE INDEX (uq_chain_seq) JOIN JSON_TABLE(?, \'$[*]\' COLUMNS (' +
         'chain VARCHAR(16) ' + type('state_checkpoints', 'chain') + ' PATH \'$.chain\', ' +
         'network VARCHAR(16) ' + type('state_checkpoints', 'network') + ' PATH \'$.network\', ' +
         'checkpoint_seq DECIMAL(20,0) PATH \'$.checkpoint_seq\')) j ' +
         'ON j.chain = s.chain AND j.network = s.network ' +
         'AND j.checkpoint_seq = s.checkpoint_seq SET s.batch_seq = ? WHERE s.batch_seq IS NULL',
         [json(ids.checkpoints), batchSeq]],
        ['UPDATE price_snapshots p FORCE INDEX (idx_round_pair) JOIN JSON_TABLE(?, \'$[*]\' COLUMNS (' +
         'round_number DECIMAL(20,0) PATH \'$.round_number\', ' +
         'coin_pair VARCHAR(64) ' + type('price_snapshots', 'coin_pair') + ' PATH \'$.coin_pair\', ' +
         'row_status VARCHAR(32) ' + type('price_snapshots', 'status') + ' PATH \'$.status\', ' +
         'batch_block_time DECIMAL(20,0) PATH \'$.batch_block_time\', ' +
         'proof_sha VARCHAR(64) ' + type('price_snapshots', 'consensus_proof') + ' PATH \'$.proof_sha\', ' +
         'reference_block DECIMAL(20,0) PATH \'$.reference_block\' NULL ON EMPTY, ' +
         'source_action_index DECIMAL(20,0) PATH \'$.source_action_index\' NULL ON EMPTY)) j ' +
         'ON j.round_number = p.round_number AND j.coin_pair = p.coin_pair ' +
         'SET p.batch_seq = ?, p.archived_status = j.row_status, p.archived_batch_block_time = j.batch_block_time, ' +
         'p.archived_proof_sha = j.proof_sha, p.archived_reference_block = j.reference_block, ' +
         'p.archived_source_action_index = j.source_action_index WHERE j.row_status = p.status AND ' +
         'p.batch_block_time = j.batch_block_time AND SHA2(p.consensus_proof, 256) = j.proof_sha AND ' +
         'p.reference_block <=> j.reference_block AND p.source_action_index <=> j.source_action_index AND ' +
         '(p.batch_seq IS NULL OR p.archived_status <> p.status OR ' +
         'p.archived_batch_block_time <> p.batch_block_time OR p.archived_proof_sha <> SHA2(p.consensus_proof, 256) OR ' +
         'NOT (p.archived_reference_block <=> p.reference_block) OR ' +
         'NOT (p.archived_source_action_index <=> p.source_action_index))', [json(ids.prices), batchSeq]],
        ['UPDATE archive_price_tombstones t FORCE INDEX (PRIMARY) JOIN JSON_TABLE(?, \'$[*]\' COLUMNS (' +
         'round_number DECIMAL(20,0) PATH \'$.round_number\', ' +
         'coin_pair VARCHAR(64) ' + type('archive_price_tombstones', 'coin_pair') + ' PATH \'$.coin_pair\')) j ' +
         'ON j.round_number = t.round_number AND j.coin_pair = t.coin_pair SET t.batch_seq = ? ' +
         'WHERE t.batch_seq IS NULL AND NOT EXISTS (SELECT 1 FROM price_snapshots p WHERE ' +
         'p.round_number = t.round_number AND p.coin_pair = t.coin_pair)', [json(ids.tombstones), batchSeq]],
        ['UPDATE list_snapshots l FORCE INDEX (snapshot_id) JOIN JSON_TABLE(?, \'$[*]\' COLUMNS (' +
         'snapshot_id VARCHAR(255) ' + type('list_snapshots', 'snapshot_id') + ' PATH \'$.snapshot_id\')) j ' +
         'ON j.snapshot_id = l.snapshot_id ' +
         'SET l.batch_seq = ?, l.anchor_txid = COALESCE(?, l.anchor_txid) WHERE l.batch_seq IS NULL',
         [json(ids.lists), batchSeq, txid]]
    ];
}

module.exports = {
    async getAnchorRootBulkColumnTypes() {
        let pending = rootBackfillCollationCache.get(this);
        if (!pending) {
            pending = this.doQuery(ROOT_BACKFILL_COLLATION_SQL).then(rootBackfillColumnTypes);
            rootBackfillCollationCache.set(this, pending);
            pending.catch(() => rootBackfillCollationCache.delete(this));
        }
        return pending;
    },

    async updateAnchorRootBatchRows(batchSeq, txid, ids, transactionConnection, discoveredTypes) {
        const types = discoveredTypes || await this.getAnchorRootBulkColumnTypes();
        const type = (table, column) => types[table + '.' + column];
        const json = value => JSON.stringify(Array.isArray(value) ? value : []);
        const queries = primaryQueries(batchSeq, txid, ids, type, json)
            .concat(consensusQueries(batchSeq, txid, ids, type, json));
        const run = async conn => {
            for (const [sql, args] of queries) await conn.query(sql, args);
        };
        if (transactionConnection) return run(transactionConnection);
        return this.withTransaction(run);
    }
};
