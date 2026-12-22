'use strict';

// Copyright © 2025-2026 Dankest, LLC
// SPDX-License-Identifier: AGPL-3.0-or-later

const fs = require('fs');
const path = require('path');
const sinon = require('sinon');
const { expect } = require('chai');
const Consensus = require('../../../../../src/consensus/pbft.js');
const ConfigParams = require('../../../../../src/hub/config_params.js');
const configQueries = require('../../../../../src/db/configs.js');
const { createMockHub } = require('../../../../helpers/mockHub.js');
const { waitUntil } = require('../../../../helpers/waitUntil.js');

const LOW = {
    bitcoin: { regtest: { fees: {
        GAS_PRICE: '10', ACTIVATION_DELAY_BLOCKS: '4'
    } } }
};
const HIGH = {
    bitcoin: { regtest: { fees: {
        GAS_PRICE: '20', EXPIRATION_FEE_PER_DAY: '2'
    } } }
};

function rowKey(row) {
    return [row.coin, row.network, row.module, row.paramName].join('|');
}

class MemoryConfigDb {
    constructor() { this.rows = new Map(); }

    async setParamsAtSeq(rows, seq) {
        for (const row of rows) {
            const key = rowKey(row);
            const current = this.rows.get(key);
            if (!current || seq >= current.writeSeq)
                this.rows.set(key, { value: row.paramValue, writeSeq: seq });
        }
        return rows.length;
    }

    values() {
        return Object.fromEntries([...this.rows].map(([key, row]) => [key, row.value]));
    }
}

async function applyRounds(order) {
    const params = new ConfigParams();
    params.network = 'regtest';
    params.db = new MemoryConfigDb();
    const hub = createMockHub({ network: 'regtest' });
    hub.applyConfig = sinon.stub((...args) => params.applyConfig(...args));
    const consensus = new Consensus(hub);
    for (const round of order) {
        consensus.pendingProposals.set(round.seq, committedProposal(round.seq, 0, round.config));
        consensus.checkCommitQuorum(round.seq);
        await waitUntil(() => !consensus.pendingProposals.has(round.seq), {
            label: 'committed config round ' + round.seq
        });
    }
    return params.db.values();
}

function committedProposal(seq, blockHeight, config = HIGH) {
    return {
        config,
        btcBlockHeight: blockHeight,
        prepares: new Set(['validator']),
        commits: new Set(['validator']),
        quorum: 1,
        weighted: false,
        resolved: false,
        applied: false,
        timer: null,
        resolve: null,
        reject: null
    };
}

async function applyCommittedRound(network, seq, blockHeight) {
    const hub = createMockHub({ network });
    const consensus = new Consensus(hub);
    consensus.pendingProposals.set(seq, committedProposal(seq, blockHeight));
    consensus.checkCommitQuorum(seq);
    await waitUntil(() => !consensus.pendingProposals.has(seq), {
        label: 'committed config round ' + seq
    });
    return { hub, consensus };
}

describe('PBFT per-key config sequence', function () {
    afterEach(function () { sinon.restore(); });

    it('converges overlapping and disjoint keys in both arrival orders', async function () {
        const ascending = await applyRounds([
            { seq: 40, config: LOW }, { seq: 41, config: HIGH }
        ]);
        const descending = await applyRounds([
            { seq: 41, config: HIGH }, { seq: 40, config: LOW }
        ]);

        expect(descending).to.deep.equal(ascending);
        expect(ascending).to.deep.equal({
            'bitcoin|regtest|fees|GAS_PRICE': '20',
            'bitcoin|regtest|fees|ACTIVATION_DELAY_BLOCKS': '4',
            'bitcoin|regtest|fees|EXPIRATION_FEE_PER_DAY': '2'
        });
    });

    it('uses sequence-aware writes and forward-only last_seq on gated regtest', async function () {
        const { hub } = await applyCommittedRound('regtest', 41, 0);
        expect(hub.applyConfig.calledOnceWithExactly(HIGH, 0, 41)).to.equal(true);
        expect(hub.db.doQuery.calledWithMatch(
            sinon.match('CAST(value AS UNSIGNED)'), ['last_seq', '41', '41', '41']
        )).to.equal(true);
    });
});

describe('PBFT per-key config sequence boundaries', function () {
    afterEach(function () { sinon.restore(); });

    it('preserves legacy writes below the unarmed mainnet gate', async function () {
        const { hub } = await applyCommittedRound('mainnet', 41, 999999);
        expect(hub.applyConfig.calledOnceWithExactly(HIGH, 999999, null)).to.equal(true);
        expect(hub.db.doQuery.calledWithMatch(
            sinon.match('ON DUPLICATE KEY UPDATE value = ?'), ['last_seq', '41', '41']
        )).to.equal(true);
    });

    it('builds a conditional per-key upsert without exposing write_seq on reads', async function () {
        const db = { doQuery: sinon.stub().resolves([]) };
        const rows = [{
            coin: 'bitcoin', network: 'regtest', module: 'fees',
            paramName: 'GAS_PRICE', paramValue: '20'
        }];
        await configQueries.setParamsAtSeq.call(db, rows, 41);
        const [writeSql, writeArgs] = db.doQuery.firstCall.args;
        expect(writeSql).to.include('VALUES(write_seq) >= write_seq');
        expect(writeSql.indexOf('param_value = IF')).to.be.lessThan(writeSql.indexOf('write_seq = GREATEST'));
        expect(writeArgs).to.deep.equal(['bitcoin', 'regtest', 'fees', 'GAS_PRICE', '20', 41]);

        db.doQuery.resetHistory();
        await configQueries.getAllConfigs.call(db);
        expect(db.doQuery.firstCall.args[0]).to.not.include('write_seq');
    });

    it('adds write_seq through bootstrap and the automatic migration with default zero', function () {
        const sqlDir = path.resolve(__dirname, '../../../../../src/sql');
        const bootstrap = fs.readFileSync(path.join(sqlDir, 'configs.sql'), 'utf8');
        const migration = fs.readFileSync(
            path.join(sqlDir, 'migrations/2026-12-21-configs-write-seq.sql'), 'utf8');
        for (const sql of [bootstrap, migration])
            expect(sql).to.match(/`?write_seq`?\s+BIGINT UNSIGNED NOT NULL DEFAULT 0/);
        expect(migration).to.include('xchain:migration mode=auto');
    });
});
