'use strict';

// Copyright © 2025-2026 Dankest, LLC
// SPDX-License-Identifier: AGPL-3.0-or-later

const mariadb = require('mariadb');
const { expect } = require('chai');
const Database = require('../../../src/db/index.js');

const PORT = Number(process.env.TEST_DB_PORT || 33559);
const DB_NAME = 'rootframe_accept_' + process.pid + '_' + Date.now();
const ROOT = 'f'.repeat(64);

let admin;
let db;

function tablePlan(rows, table) {
    return rows.find(row => String(row.table) === table);
}

async function bulkStatements(ids) {
    const statements = [];
    await db.updateAnchorRootBatchRows(18, ROOT, ids, {
        query: async (sql, args) => { statements.push({ sql, args }); return {}; }
    });
    return statements;
}

async function explain(statement) {
    return db.doQuery('EXPLAIN ' + statement.sql, statement.args);
}

async function setupBulkPlans() {
    admin = await mariadb.createConnection({
        host: '127.0.0.1', port: PORT, user: 'root', password: ''
    });
    const server = await admin.query('SELECT VERSION() AS version');
    expect(server[0].version).to.match(/^10\.11\./);
    await admin.query('CREATE DATABASE `' + DB_NAME +
        '` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci');
    db = new Database('127.0.0.1', PORT, DB_NAME, 'root', '');
    await db.verifyTables();
    await db.runMigrations();
    await db.doQuery(
        "INSERT INTO cross_chain_matches (match_id, snapshot_block, network, a_chain, " +
        "a_action_index, a_tick, a_amount, a_payout_addr, b_chain, b_action_index, b_tick, " +
        "b_amount, b_payout_addr, effective_time, validator_signatures, status) " +
        "SELECT CONCAT('m-', seq), seq, 'mainnet', 'BTC', seq, 'T', '1', 'a', " +
        "'LTC', seq, 'T', '2', 'b', seq, '[]', 'finalized' FROM seq_1_to_20000");
    await db.doQuery(
        "INSERT INTO state_checkpoints (chain, network, block_index, block_hash, ledger_hash, " +
        "actions_hash, contract_hash, checkpoint_seq, snapshot_block, validator_signatures) " +
        "SELECT ELT(1 + seq MOD 3, 'BTC','DOGE','LTC'), 'mainnet', seq, REPEAT('b',64), " +
        "REPEAT('c',64), REPEAT('d',64), REPEAT('e',64), 2000000 + seq, " +
        "2000000 + seq, '[]' FROM seq_1_to_30000");
    await db.doQuery('ANALYZE TABLE cross_chain_matches');
    await db.doQuery('ANALYZE TABLE state_checkpoints');
}

async function teardownBulkPlans() {
    if(db) await db.pool.end();
    if(admin) {
        await admin.query('DROP DATABASE `' + DB_NAME + '`');
        await admin.end();
    }
}

function registerIndexedPlanCases() {
    it('B3 uses the match_id index for a one-row bulk stamp', async function () {
        const statements = await bulkStatements({
            matches: [{ match_id: 'm-1', status: 'finalized' }]
        });
        const plan = tablePlan(await explain(statements[0]), 'm');
        expect(plan, 'cross_chain_matches plan').to.exist;
        expect(plan.type).to.not.equal('ALL');
        expect(plan.key).to.equal('match_id');
        expect(Number(plan.rows)).to.be.at.most(2);
    });

    it('S1 preserves the utf8mb3 match key as an indexed comparison', async function () {
        const columns = await db.doQuery(
            "SELECT character_set_name, collation_name FROM information_schema.columns " +
            "WHERE table_schema = ? AND table_name = 'cross_chain_matches' AND column_name = 'match_id'",
            [DB_NAME]);
        expect(columns[0]).to.include({
            character_set_name: 'utf8mb3', collation_name: 'utf8mb3_general_ci'
        });
        const statements = await bulkStatements({
            matches: [{ match_id: 'm-2', status: 'finalized' }]
        });
        const plan = tablePlan(await explain(statements[0]), 'm');
        expect(plan.type, 'collation coercion must not turn the keyed join into a table scan')
            .to.not.equal('ALL');
    });

    it('S2 uses uq_chain_seq for a one-row checkpoint bulk stamp', async function () {
        const statements = await bulkStatements({
            checkpoints: [{ chain: 'BTC', network: 'mainnet', checkpoint_seq: 2000003 }]
        });
        const checkpointStatement = statements.find(statement =>
            /^UPDATE state_checkpoints /.test(statement.sql));
        const plan = tablePlan(await explain(checkpointStatement), 's');
        expect(plan, 'state_checkpoints plan').to.exist;
        expect(plan.type).to.not.equal('ALL');
        expect(plan.key).to.equal('uq_chain_seq');
        expect(Number(plan.rows)).to.be.at.most(2);
    });
}

function registerMatchLockCase() {
    it('S3 does not lock an unrelated match writer during a one-row stamp', async function () {
        const statements = await bulkStatements({
            matches: [{ match_id: 'm-3', status: 'finalized' }]
        });
        const writer = await mariadb.createConnection({
            host: '127.0.0.1', port: PORT, user: 'root', password: '', database: DB_NAME
        });
        const stamper = await mariadb.createConnection({
            host: '127.0.0.1', port: PORT, user: 'root', password: '', database: DB_NAME
        });
        let writerError;
        try {
            await writer.query('SET SESSION innodb_lock_wait_timeout = 1');
            await stamper.beginTransaction();
            await stamper.query(statements[0].sql, statements[0].args);
            try {
                await writer.query(
                    "UPDATE cross_chain_matches SET effective_time = effective_time WHERE match_id = 'm-19999'");
            } catch(error) {
                writerError = error;
            }
        } finally {
            await stamper.rollback();
            await writer.end();
            await stamper.end();
        }
        expect(writerError, 'the unrelated indexed row must remain writable').to.equal(undefined);
    });
}

function registerCheckpointLockCase() {
    it('S4 does not gap-lock an unrelated checkpoint insert during a one-row stamp', async function () {
        const statements = await bulkStatements({
            checkpoints: [{ chain: 'BTC', network: 'mainnet', checkpoint_seq: 2000003 }]
        });
        const checkpointStatement = statements.find(statement =>
            /^UPDATE state_checkpoints /.test(statement.sql));
        const writer = await mariadb.createConnection({
            host: '127.0.0.1', port: PORT, user: 'root', password: '', database: DB_NAME
        });
        const stamper = await mariadb.createConnection({
            host: '127.0.0.1', port: PORT, user: 'root', password: '', database: DB_NAME
        });
        let writerError;
        try {
            await writer.query('SET SESSION innodb_lock_wait_timeout = 1');
            await stamper.beginTransaction();
            await stamper.query(checkpointStatement.sql, checkpointStatement.args);
            try {
                await writer.query(
                    "INSERT INTO state_checkpoints (chain, network, block_index, block_hash, " +
                    "ledger_hash, actions_hash, contract_hash, checkpoint_seq, snapshot_block, " +
                    "validator_signatures) VALUES ('BTC','mainnet',9999999,'b','c','d','e'," +
                    "9999999,9999999,'[]')");
            } catch(error) {
                writerError = error;
            }
        } finally {
            await stamper.rollback();
            await writer.end();
            await stamper.end();
        }
        expect(writerError, 'an unrelated checkpoint insert must remain writable').to.equal(undefined);
    });
}

describe('rootframe bulk-plan acceptance on MariaDB 10.11', function () {
    this.timeout(30000);
    before(setupBulkPlans);
    after(teardownBulkPlans);
    registerIndexedPlanCases();
    registerMatchLockCase();
    registerCheckpointLockCase();
});
