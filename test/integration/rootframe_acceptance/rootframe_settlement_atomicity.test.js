'use strict';

// Copyright (c) 2025-2026 Dankest, LLC
// SPDX-License-Identifier: AGPL-3.0-or-later

const crypto = require('node:crypto');
const mariadb = require('mariadb');
const { expect } = require('chai');
const Database = require('../../../src/db/index.js');
const rowsMethods = require('../../../src/anchor/publisher/archive/rows.js');
const rootStoreMethods = require('../../../src/anchor/publisher/archive/root/root_store.js');

const PORT = Number(process.env.TEST_DB_PORT || 33561);
const DB_NAME = 'root_settlement_atomicity_' + process.pid + '_' + Date.now();
const AUTHOR = 'a'.repeat(64);
const TXID = 'b'.repeat(64);

let admin;
let db;

function leafRoot(kind, row) {
    const rowJson = JSON.stringify(row);
    const joined = Buffer.from(['XCAROW', '1', kind, rowJson].join('\0'));
    return crypto.createHash('sha256').update(Buffer.concat([Buffer.from([0]), joined])).digest('hex');
}

async function seedMatch(matchId) {
    await db.doQuery(
        'INSERT INTO cross_chain_matches (match_id, snapshot_block, network, a_chain, a_action_index, ' +
        'a_tick, a_amount, a_payout_addr, b_chain, b_action_index, b_tick, b_amount, b_payout_addr, ' +
        'effective_time, validator_signatures, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        [matchId, 1, 'regtest', 'BTC', 1, 'BTC', '1', 'btc-address',
            'LTC', 2, 'LTC', '2', 'ltc-address', 3, '[]', 'finalized']);
}

async function setupSettlementDatabase() {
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
}

async function teardownSettlementDatabase() {
    if (db) await db.close();
    if (admin) {
        await admin.query('DROP DATABASE `' + DB_NAME + '`');
        await admin.end();
    }
}

describe('root settlement atomicity on MariaDB 10.11', function () {
    this.timeout(30000);
    before(setupSettlementDatabase);
    after(teardownSettlementDatabase);

    it('rolls back stamps when batch creation fails and completes on retry', async function () {
        const match = { match_id: 'atomic-match', status: 'finalized' };
        const bodyJson = JSON.stringify({ v: 1, network: 'regtest', batch_seq: 27, matches: [match] });
        const rowRoot = leafRoot('matches', match);
        const publisher = Object.assign({ db }, rowsMethods, rootStoreMethods);
        const expected = {
            network: 'regtest', rowRoot, author: AUTHOR, batchSeq: 27,
            rowCount: 1, matchCount: 1, anchorTxid: TXID, dogeBlock: 100
        };
        await seedMatch(match.match_id);
        await db.doQuery(
            "CREATE TRIGGER root_batch_force_failure BEFORE INSERT ON anchor_root_batches " +
            "FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'forced batch create failure'");

        let failure;
        try {
            await publisher.settleRootArchiveBody(expected, bodyJson);
        } catch (error) {
            failure = error;
        }
        expect(failure).to.be.an('error');
        expect(failure.message).to.include('forced batch create failure');

        const afterFailure = await db.doQuery(
            'SELECT batch_seq FROM cross_chain_matches WHERE match_id = ?', [match.match_id]);
        const missingBatch = await db.doQuery(
            'SELECT 1 FROM anchor_root_batches WHERE network = ? AND row_root = ?',
            ['regtest', rowRoot]);
        expect(afterFailure[0].batch_seq).to.equal(null);
        expect(missingBatch).to.have.lengthOf(0);

        await db.doQuery('DROP TRIGGER root_batch_force_failure');
        await publisher.settleRootArchiveBody(expected, bodyJson);

        const settledMatch = await db.doQuery(
            'SELECT batch_seq, anchor_txid FROM cross_chain_matches WHERE match_id = ?', [match.match_id]);
        const settledBatch = await db.getAnchorRootBatch('regtest', rowRoot);
        expect(Number(settledMatch[0].batch_seq)).to.equal(27);
        expect(settledMatch[0].anchor_txid).to.equal(TXID);
        expect(settledBatch).to.have.lengthOf(1);
        expect(settledBatch[0]).to.include({ status: 'anchored', anchor_txid: TXID });
    });
});
