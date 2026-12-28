'use strict';

// Copyright © 2025-2026 Dankest, LLC
// SPDX-License-Identifier: AGPL-3.0-or-later

const crypto = require('node:crypto');
const mariadb = require('mariadb');
const { expect } = require('chai');
const Database = require('../../../src/db');
const rowsMethods = require('../../../src/anchor/publisher/archive/rows.js');
const publishMethods = require('../../../src/anchor/publisher/archive/publish.js');
const resumeMethods = require('../../../src/anchor/publisher/archive/resume.js');
const finalizedMethods = require('../../../src/anchor/publisher/archive/finalized.js');
const finalizedApplyMethods = require('../../../src/anchor/publisher/archive/finalized_apply.js');

const TABLES = [
    'cross_chain_matches', 'cross_chain_calls', 'validator_rewards', 'bridge_transfers',
    'policy_snapshots', 'state_checkpoints', 'price_snapshots',
    'archive_price_tombstones', 'list_snapshots'
];
const LEADER_TXID = '1'.repeat(64);
const FOLLOWER_TXID = '2'.repeat(64);
const PUBKEY = 'a'.repeat(64);
const UTF8MB4_NAME = 'Root archive \u{1F333} \u{1F680}';
const PORT = Number(process.env.TEST_DB_PORT || 33559);
const DB_NAME = 'root_backfill_' + process.pid + '_' + Date.now();

let db;
let admin;

function sha256(value) {
    return crypto.createHash('sha256').update(value).digest('hex');
}

function fixture(tag, number) {
    const proof = JSON.stringify({ batch: tag, note: '価格-' + tag });
    const pair = 'BTC/円' + number;
    const tombstonePair = 'DOGE/円' + number;
    return {
        tag, number, proof, pair, tombstonePair,
        match: { match_id: tag + '-照合', status: 'finalized' },
        call: { call_id: tag + '-呼出', phase: 'dispatch', status: 'finalized' },
        reward: {
            reward_type: 'anchor_bundle', round_number: number,
            validator_pubkey: PUBKEY, round_qualifier: number + 1000
        },
        bridge: { transfer_id: sha256('bridge-' + tag), status: 'finalized' },
        policy: { snapshot_id: sha256('policy-id-' + tag) },
        checkpoint: { chain: tag === 'leader' ? 'BTC' : 'LTC', network: 'regtest', checkpoint_seq: number },
        price: {
            round_number: number, coin_pair: pair, status: 'finalized',
            batch_block_time: number + 500, proof_sha: sha256(proof),
            reference_block: number + 600, source_action_index: number + 700
        },
        tombstone: { round_number: number + 1, coin_pair: tombstonePair },
        list: { snapshot_id: sha256('list-' + tag) }
    };
}

async function clearTables() {
    for (const table of TABLES) await db.doQuery('TRUNCATE TABLE `' + table + '`');
}

async function seedFixture(f) {
    await db.doQuery(
        'INSERT INTO cross_chain_matches (match_id, snapshot_block, network, a_chain, a_action_index, ' +
        'a_tick, a_amount, a_payout_addr, b_chain, b_action_index, b_tick, b_amount, b_payout_addr, ' +
        'effective_time, validator_signatures, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        [f.match.match_id, f.number, 'regtest', 'BTC', f.number, '猫', '1', 'btc-address',
            'LTC', f.number + 1, '犬', '2', 'ltc-address', f.number + 2, '[]', 'finalized']);
    await db.doQuery(
        'INSERT INTO cross_chain_calls (call_id, phase, snapshot_block, network, source_chain, ' +
        'source_action_index, source_contract_index, target_chain, target_contract_index, method, ' +
        'params_json, gas_limit, effective_time, validator_signatures, status) ' +
        'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        [f.call.call_id, 'dispatch', f.number, 'regtest', 'BTC', f.number, 1, 'LTC', 2,
            '転送', '["値"]', 1000, f.number + 2, '[]', 'finalized']);
    await db.doQuery(
        'INSERT INTO validator_rewards (validator_pubkey, round_number, reward_type, amount, round_qualifier) ' +
        'VALUES (?, ?, ?, ?, ?)',
        [PUBKEY, f.number, 'anchor_bundle', '1', f.number + 1000]);
    await db.doQuery(
        'INSERT INTO bridge_transfers (transfer_id, snapshot_block, network, src_chain, src_action_index, ' +
        'src_address, dest_chain, dest_address, tick, decimals, amount, effective_time, validator_signatures, status) ' +
        'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        [f.bridge.transfer_id, f.number, 'regtest', 'BTC', f.number, '送信元', 'LTC', '宛先',
            '資産', 8, '1.00000000', f.number + 2, '[]', 'finalized']);
    await db.doQuery(
        'INSERT INTO policy_snapshots (snapshot_id, snapshot_block, origin_chain, tick, policy_seq, ' +
        'origin_block, policy_hash, allow_list, sleeping, effective_time, network, validator_signatures) ' +
        'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        [f.policy.snapshot_id, f.number, 'BTC', '政策', f.number, f.number,
            sha256('policy-' + f.tag), '["許可"]', 0, f.number + 2, 'regtest', '[]']);
    await db.doQuery(
        'INSERT INTO state_checkpoints (chain, network, block_index, block_hash, ledger_hash, actions_hash, ' +
        'contract_hash, checkpoint_seq, snapshot_block, validator_signatures) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        [f.checkpoint.chain, 'regtest', f.number, 'b'.repeat(64), 'c'.repeat(64),
            'd'.repeat(64), 'e'.repeat(64), f.number, f.number, '[]']);
    await db.doQuery(
        'INSERT INTO price_snapshots (round_number, coin_pair, price, reference_block, reference_chain, ' +
        'block_timestamp, validator_count, consensus_proof, status, source_chain, source_action_index, ' +
        'batch_block_time) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        [f.number, f.pair, '1.23', f.number + 600, 'BTC', f.number + 3, 1, f.proof,
            'finalized', 'DOGE', f.number + 700, f.number + 500]);
    await db.doQuery(
        'INSERT INTO archive_price_tombstones (round_number, coin_pair) VALUES (?, ?)',
        [f.number + 1, f.tombstonePair]);
    await db.doQuery(
        'INSERT INTO list_snapshots (snapshot_id, snapshot_block, network, home_chain, home_list_index, ' +
        'list_type, seq, kind, added, removed, name, description, validator_signatures) ' +
        'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        [f.list.snapshot_id, f.number, 'regtest', 'BTC', f.number, 2, f.number, 'allow',
            '["追加"]', '[]', UTF8MB4_NAME + '-' + f.tag, '四-byte metadata \u{1F30D}', '[]']);
}

function ids(f) {
    return {
        matchIds: [f.match], callIds: [f.call], rewardIds: [f.reward],
        bridgeIds: [f.bridge], policyIds: [f.policy], checkpointIds: [f.checkpoint],
        priceIds: [f.price], tombstoneIds: [f.tombstone], listIds: [f.list]
    };
}

function leaderPublisher(f) {
    const selected = ids(f);
    return Object.assign({}, publishMethods, resumeMethods, rowsMethods, {
        db,
        identity: { getPubkeyHex: () => PUBKEY },
        getLiveArchiveIntent: async () => null,
        anchorIntentHolds: () => false,
        collectArchiveAttestation: async () => ({ attested: false, sigs: [] }),
        archiveHeadPayload: () => ({}),
        archiveHeadBroadcaster: () => null,
        sendArchiveHead: async () => ({ txid: LEADER_TXID }),
        noteOwnArchiveSeq: () => {},
        markArchiveSent: async () => {},
        notePendingConfirmation: () => {},
        broadcastArchiveChunks: async () => 0,
        archiveOnChainValid: () => true,
        markArchiveBackfilled: async () => {},
        markArchiveFinalized: async () => {},
        markArchiveRewarded: async () => {},
        settleResumedArchiveIntent: async () => {},
        announceArchiveFinalized: () => {},
        recordArchivePublish: () => {},
        round: {
            batchSeq: 18, count: 1, crc: '00000000', chunks: [],
            cp: { chain: 'BTC', network: 'regtest', block_index: f.number, checkpoint_seq: f.number, snapshot_block: f.number },
            signer: {}, signatures: new Map(), rowsFingerprint: 'leader-fixture',
            ...selected
        }
    });
}

function legacyFollower() {
    return Object.assign({}, rowsMethods, finalizedMethods, finalizedApplyMethods, {
        db,
        verifyFinalizedArchiveBackfill: async () => 'verified'
    });
}

async function countBulkStatements(action) {
    const original = db.withTransaction;
    let count = 0;
    db.withTransaction = function (work) {
        return original.call(this, async conn => {
            const query = conn.query.bind(conn);
            conn.query = function (sql, args) {
                if (String(sql).includes('JSON_TABLE')) count += 1;
                return query(sql, args);
            };
            return work(conn);
        });
    };
    try {
        await action();
    } finally {
        db.withTransaction = original;
    }
    return count;
}

async function explainBulkStatements(f) {
    const selected = ids(f);
    const statements = [];
    await db.updateAnchorRootBatchRows(18, LEADER_TXID, {
        matches: selected.matchIds, calls: selected.callIds,
        rewards: selected.rewardIds.map(reward => ({
            ...reward, has_qualifier: reward.round_qualifier == null ? 0 : 1
        })),
        bridges: selected.bridgeIds, policies: selected.policyIds,
        checkpoints: selected.checkpointIds, prices: selected.priceIds,
        tombstones: selected.tombstoneIds, lists: selected.listIds
    }, { query: async (sql, args) => statements.push({ sql, args }) });
    const targets = [
        ['cross_chain_matches', 'm'], ['cross_chain_calls', 'c'],
        ['validator_rewards', 'r'], ['bridge_transfers', 'b'],
        ['policy_snapshots', 'p'], ['state_checkpoints', 's'],
        ['price_snapshots', 'p'], ['archive_price_tombstones', 't'],
        ['list_snapshots', 'l']
    ];
    const types = {};
    for (let i = 0; i < statements.length; i += 1) {
        const plan = await db.doQuery('EXPLAIN ' + statements[i].sql, statements[i].args);
        const target = plan.find(row => String(row.table) === targets[i][1]);
        expect(target, targets[i][0] + ' target plan').to.exist;
        expect(['ref', 'eq_ref'], targets[i][0] + ' indexed plan').to.include(target.type);
        types[targets[i][0]] = target.type;
    }
    return types;
}

async function expectStamped(f, batchSeq, txid) {
    const checks = [
        ['cross_chain_matches', 'match_id', f.match.match_id, true],
        ['cross_chain_calls', 'call_id', f.call.call_id, true],
        ['bridge_transfers', 'transfer_id', f.bridge.transfer_id, true]
    ];
    for (const [table, key, value, status] of checks) {
        const found = await db.doQuery(
            'SELECT batch_seq, archived_status, anchor_txid FROM `' + table + '` WHERE `' + key + '` = ?', [value]);
        expect(found).to.have.lengthOf(1);
        expect(Number(found[0].batch_seq)).to.equal(batchSeq);
        if (status) expect(found[0].archived_status).to.equal('finalized');
        expect(found[0].anchor_txid).to.equal(txid);
    }
    const reward = await db.doQuery(
        'SELECT batch_seq FROM validator_rewards WHERE round_number = ? AND round_qualifier = ?',
        [f.number, f.number + 1000]);
    expect(Number(reward[0].batch_seq)).to.equal(batchSeq);
    for (const [table, key, value] of [
        ['policy_snapshots', 'snapshot_id', f.policy.snapshot_id],
        ['list_snapshots', 'snapshot_id', f.list.snapshot_id]
    ]) {
        const found = await db.doQuery(
            'SELECT batch_seq, anchor_txid FROM `' + table + '` WHERE `' + key + '` = ?', [value]);
        expect(Number(found[0].batch_seq)).to.equal(batchSeq);
        expect(found[0].anchor_txid).to.equal(txid);
    }
    const checkpoint = await db.doQuery(
        'SELECT batch_seq FROM state_checkpoints WHERE chain = ? AND network = ? AND checkpoint_seq = ?',
        [f.checkpoint.chain, 'regtest', f.number]);
    expect(Number(checkpoint[0].batch_seq)).to.equal(batchSeq);
    const price = await db.doQuery(
        'SELECT batch_seq, archived_status, archived_batch_block_time, archived_proof_sha, ' +
        'archived_reference_block, archived_source_action_index, archive_pending FROM price_snapshots ' +
        'WHERE round_number = ? AND coin_pair = ?', [f.number, f.pair]);
    expect(Number(price[0].batch_seq)).to.equal(batchSeq);
    expect(price[0].archived_status).to.equal('finalized');
    expect(Number(price[0].archived_batch_block_time)).to.equal(f.number + 500);
    expect(price[0].archived_proof_sha).to.equal(sha256(f.proof));
    expect(Number(price[0].archived_reference_block)).to.equal(f.number + 600);
    expect(Number(price[0].archived_source_action_index)).to.equal(f.number + 700);
    expect(Number(price[0].archive_pending)).to.equal(0);
    const tombstone = await db.doQuery(
        'SELECT batch_seq FROM archive_price_tombstones WHERE round_number = ? AND coin_pair = ?',
        [f.number + 1, f.tombstonePair]);
    expect(Number(tombstone[0].batch_seq)).to.equal(batchSeq);
    const list = await db.doQuery(
        'SELECT name, description FROM list_snapshots WHERE snapshot_id = ?', [f.list.snapshot_id]);
    expect(list[0].name).to.equal(UTF8MB4_NAME + '-' + f.tag);
    expect(list[0].description).to.equal('四-byte metadata \u{1F30D}');
}

async function setupRootBulkDatabase() {
    try {
        admin = await mariadb.createConnection({
            host: '127.0.0.1', port: PORT, user: 'root', password: ''
        });
        await admin.query('CREATE DATABASE `' + DB_NAME +
            '` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci');
        db = new Database('127.0.0.1', PORT, DB_NAME, 'root', '');
        await db.verifyTables();
        await db.runMigrations();
    } catch (error) {
        if (Object.prototype.hasOwnProperty.call(process.env, 'TEST_DB_PASS')) throw error;
        console.warn('MariaDB unavailable; skipping root bulk backfill integration tests');
        this.skip();
    }
    const server = await db.doQuery(
        'SELECT VERSION() AS version, @@character_set_database AS charset, @@collation_database AS collation');
    expect(server[0].version).to.match(/^(10\.11|11\.)/);
    expect(server[0].charset).to.equal('utf8mb4');
    expect(server[0].collation).to.equal('utf8mb4_unicode_ci');
    const collations = await db.doQuery(
        'SELECT TABLE_NAME AS table_name, TABLE_COLLATION AS table_collation ' +
        'FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? AND TABLE_NAME IN (' +
        TABLES.map(() => '?').join(',') + ')', [DB_NAME, ...TABLES]);
    const byTable = Object.fromEntries(collations.map(row => [row.table_name, row.table_collation]));
    for (const table of TABLES) {
        expect(byTable[table], table + ' collation').to.equal(
            table === 'validator_rewards' || table === 'price_snapshots' ?
                'utf8mb4_unicode_ci' : 'utf8mb3_general_ci');
    }
}

async function teardownRootBulkDatabase() {
    if (db) await db.close();
    if (admin) {
        await admin.query('DROP DATABASE `' + DB_NAME + '`');
        await admin.end();
    }
}

function registerLeaderBulkCases() {
    it('executes leader publish bookkeeping as nine bulk statements and preserves utf8mb4 data', async function () {
        const f = fixture('leader', 81001, '3');
        await seedFixture(f);
        const publisher = leaderPublisher(f);
        const count = await countBulkStatements(() => publisher.publishArchive(publisher.round));
        expect(count).to.equal(9);
        await expectStamped(f, 18, LEADER_TXID);
    });

    it('uses ref or eq_ref for every table in the production collation mix', async function () {
        const f = fixture('plans', 81004);
        await seedFixture(f);
        for (let i = 0; i < 128; i += 1)
            await seedFixture(fixture('plan-fill-' + i, 82000 + i));
        for (const table of TABLES) await db.doQuery('ANALYZE TABLE `' + table + '`');
        const types = await explainBulkStatements(f);
        expect(types).to.have.keys(TABLES);
    });
}

function registerFollowerBulkCases() {
    it('executes the legacy FINALIZED apply path as nine bulk statements', async function () {
        const f = fixture('follower', 81002, '4');
        await seedFixture(f);
        const selected = ids(f);
        const follower = legacyFollower();
        const data = {
            batch_seq: 19, txid: FOLLOWER_TXID, matches: selected.matchIds
        };
        const quorumRows = {
            bridges: selected.bridgeIds, policies: selected.policyIds, lists: selected.listIds,
            checkpoints: selected.checkpointIds, prices: selected.priceIds,
            tombstones: selected.tombstoneIds
        };
        const count = await countBulkStatements(() => follower.stageFinalizedBackfill(
            data, PUBKEY, selected.callIds, selected.rewardIds, quorumRows));
        expect(count).to.equal(9);
        await expectStamped(f, 19, FOLLOWER_TXID);
    });

    it('rolls back every stamp when a later bulk statement fails', async function () {
        const f = fixture('rollback', 81003, '2');
        await seedFixture(f);
        const selected = ids(f);
        const publisher = Object.assign({}, rowsMethods, { db });
        await db.doQuery(
            "CREATE TRIGGER root_backfill_force_failure BEFORE UPDATE ON validator_rewards " +
            "FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'forced root backfill failure'");
        try {
            let failure;
            try {
                await publisher.backfillBatch(20, selected.matchIds, LEADER_TXID,
                    selected.callIds, selected.rewardIds, selected.bridgeIds,
                    selected.policyIds, selected.checkpointIds, selected.priceIds,
                    selected.tombstoneIds, selected.listIds);
            } catch (error) {
                failure = error;
            }
            expect(failure).to.be.an('error');
            expect(failure.message).to.include('forced root backfill failure');
            for (const [table, key, value] of [
                ['cross_chain_matches', 'match_id', f.match.match_id],
                ['cross_chain_calls', 'call_id', f.call.call_id]
            ]) {
                const found = await db.doQuery(
                    'SELECT batch_seq FROM `' + table + '` WHERE `' + key + '` = ?', [value]);
                expect(found).to.have.lengthOf(1);
                expect(found[0].batch_seq).to.equal(null);
            }
        } finally {
            await db.doQuery('DROP TRIGGER IF EXISTS root_backfill_force_failure');
        }
    });
}

describe('Integration: root bulk backfill on real MariaDB', function () {
    this.timeout(60000);
    before(setupRootBulkDatabase);
    beforeEach(clearTables);
    after(teardownRootBulkDatabase);
    registerLeaderBulkCases();
    registerFollowerBulkCases();
});
