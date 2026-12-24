'use strict';

// Copyright (c) 2025-2026 Dankest, LLC
// SPDX-License-Identifier: AGPL-3.0-or-later

const mariadb = require('mariadb');
const { expect } = require('chai');
const proxyquire = require('proxyquire').noCallThru();
const Database = require('../../../src/db/index.js');
const rootStore = require('../../../src/anchor/publisher/archive/root/root_store.js');
const rootSign = require('../../../src/anchor/publisher/archive/root/root_sign.js');
const rootRound = proxyquire('../../../src/anchor/publisher/archive/root/root_round.js', {
    '../../canonical_forms.js': {
        rootArchiveCanonical: (row, seq, _rowCount, _matchCount, root) =>
            row.block_index + '|' + seq + '|' + root
    },
    '../quarantine.js': {
        selfVerifiedArchive: async input => ({
            status: null, archive: input.archive, rewardRows: input.rewardRows
        })
    }
});

const PORT = Number(process.env.TEST_DB_PORT || 33564);
const DB_NAME = 'root_abandoned_retry_' + process.pid + '_' + Date.now();
const SELF = '5'.repeat(64);

let admin;
let db;

function checkpoint(blockIndex) {
    return {
        chain: 'BTC', network: 'mainnet', block_index: blockIndex,
        checkpoint_seq: blockIndex, snapshot_block: blockIndex
    };
}

function createLeader(matchIds) {
    const rows = {
        matches: matchIds.map(match_id => ({ match_id, status: 'finalized' })),
        calls: [], rewards: [], bridges: [], policies: [], lists: [],
        checkpoints: [], prices: [], tombstones: []
    };
    return Object.assign({}, rootStore, rootSign, rootRound, {
        db,
        network: 'mainnet',
        identity: { getPubkeyHex: () => SELF, sign: () => 'signature' },
        orderedBundleSections: group => group,
        cpFromRow: row => row,
        archiveSigningSet: async () => [{ pubkey: SELF, source: 'self', amount: '1' }],
        archiveSigningSetUnresolved: () => false,
        rootProtocolQuorumReady: () => true,
        getLiveArchiveIntent: async () => null,
        archiveRoundIntentHeld: () => false,
        getNextBatchSeq: async () => 20,
        reconcileRootBatchSeq: async () => false,
        ownArchiveSeqFloorUnknown: () => false,
        foldSeqSpentByOwnAddress: () => false,
        claimArchiveWrapperSlot: async () => true,
        gatherArchiveRows: async () => rows,
        resolveArchiveRewardSources: async () => [],
        archiveEmptyAfterResolution: () => false,
        buildArchive: async () => ({
            json: JSON.stringify({
                v: 1, network: 'mainnet', batch_seq: 20,
                matches: rows.matches, calls: [], rewards: []
            })
        }),
        trimTrailingArchiveRows: () => false,
        verifyArchiveRows: async () => ({ ok: true, refused: [] }),
        archiveWire: json => ({ b64: Buffer.from(json).toString('base64url') }),
        finishFoldArchiveRound: round => { round.done = true; }
    });
}

async function batchStatus(rowRoot) {
    const rows = await db.getAnchorRootBatch('mainnet', rowRoot);
    return rows[0].status;
}

describe('abandoned root retry on MariaDB 10.11', function () {
    this.timeout(90000);

    before(async function () {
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
    });

    after(async function () {
        if(db) await db.close();
        if(admin) {
            await admin.query('DROP DATABASE `' + DB_NAME + '`');
            await admin.end();
        }
    });

    it('excludes a refused row and leaves a v1.0.10 abandoned batch untouched', async function () {
        const first = await createLeader(['good', 'bad'])
            .collectRootArchive([checkpoint(100)], 'mainnet');
        expect(await batchStatus(first.rowRoot)).to.equal('proposed');

        const round = {
            rowRoot: first.rowRoot, cp: checkpoint(100),
            bundleNetwork: 'mainnet', done: false
        };
        await createLeader(['good', 'bad']).endRefusedRootRound(round);
        expect(await batchStatus(first.rowRoot)).to.equal('abandoned');

        const reusable = await db.findReusableAnchorRootBatchBySeq('mainnet', 20, SELF);
        expect(reusable).to.be.empty;

        const retry = await createLeader(['good'])
            .collectRootArchive([checkpoint(101)], 'mainnet');
        expect(JSON.parse(retry.bodyJson).matches.map(row => row.match_id))
            .to.deep.equal(['good']);
        expect(retry.rowRoot).to.not.equal(first.rowRoot);
        expect(await batchStatus(first.rowRoot)).to.equal('abandoned');
        expect(await batchStatus(retry.rowRoot)).to.equal('proposed');
    });
});
