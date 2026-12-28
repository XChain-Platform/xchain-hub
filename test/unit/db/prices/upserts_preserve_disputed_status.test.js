'use strict';

// Copyright © 2025-2026 Dankest, LLC
// SPDX-License-Identifier: AGPL-3.0-or-later

const assert = require('node:assert/strict');
const priceQueries = require('../../../../src/db/prices/index.js');

const ADMIT = { admit_block_btc: 11, admit_block_ltc: 12, admit_block_doge: 13 };

async function capture(method, replaceOnlySkipped) {
    const calls = [];
    const db = { async doQuery(sql, params) {
        calls.push({ sql: sql.replace(/\s+/g, ' ').trim(), params });
        return {};
    } };
    const common = [7, [{ pair: 'BTC/USD', coinPair: 'BTC/USD', price: '50000' }], 101];
    if (method === 'setFinalizedPriceSnapshotRound') {
        await priceQueries[method].call(db, ...common, 1700000000, 3, '[]', ADMIT);
    } else if (method === 'setPushedPriceSnapshotRound') {
        await priceQueries[method].call(db, ...common, 'DOGE', 1700000000, 3, '[]', 4, 5,
            new Date('2026-01-01T00:00:00Z'), ADMIT, replaceOnlySkipped);
    } else {
        await priceQueries[method].call(db, ...common, 'DOGE', 1700000000, 3, '{"batch":{}}', 4, 5,
            1700000100, new Date('2026-01-01T00:00:00Z'), ADMIT);
    }
    assert.equal(calls.length, 1);
    return calls[0].sql;
}

function parts(sql) {
    const marker = 'ON DUPLICATE KEY UPDATE';
    const at = sql.indexOf(marker);
    assert.notEqual(at, -1);
    return { insert: sql.slice(0, at), update: sql.slice(at) };
}

describe('finalized price snapshot upserts', () => {
    for (const method of [
        'setFinalizedPriceSnapshotRound',
        'setPushedPriceSnapshotRound',
        'setBatchPriceSnapshotRound',
    ]) {
        it(method + ' inserts finalized but cannot revive a concurrent dispute', async () => {
            const { insert, update } = parts(await capture(method));
            assert.match(insert, /'finalized'/);
            assert.match(update, /status\s*=\s*IF\(status\s*=\s*'disputed',\s*status,\s*'finalized'\)/);
            assert.doesNotMatch(update, /(?:^|,)\s*status\s*=\s*'finalized'/);
        });
    }

    it('keeps canonical landing metadata mutable while the disputed status stays fixed', async () => {
        for (const method of ['setPushedPriceSnapshotRound', 'setBatchPriceSnapshotRound']) {
            const { update } = parts(await capture(method));
            assert.match(update,
                /consensus_round\s*=\s*IF\(status\s+IN\s*\(\s*'finalized'\s*,\s*'disputed'\s*\)/);
            for (const column of ['reference_block', 'source_action_index', 'push_generation']) {
                const guarded = new RegExp(column + '\\s*=\\s*IF\\(consensus_round\\s*=\\s*2,\\s*' +
                    column + ',\\s*VALUES\\(' + column + '\\)\\)');
                assert.match(update, guarded);
            }
            assert.match(update, /consensus_round\s*=\s*1,\s*status\s*=/);
        }
    });

    it('makes a partial-round repair conditional on the row still being skipped', async () => {
        const { update } = parts(await capture('setPushedPriceSnapshotRound', true));
        const guarded = ['price', 'reference_block', 'reference_chain', 'block_timestamp',
            'validator_count', 'consensus_proof', 'source_chain', 'source_action_index',
            'push_generation', 'admit_block_btc', 'admit_block_ltc', 'admit_block_doge'];
        for (const column of guarded) {
            const pattern = new RegExp(column + "\\s*=\\s*IF\\(status\\s*=\\s*'skipped',\\s*VALUES\\(" +
                column + '\\),\\s*' + column + '\\)');
            assert.match(update, pattern, column);
        }
        assert.match(update, /status\s*=\s*IF\(status\s*=\s*'skipped',\s*'finalized',\s*status\)\s*$/);
    });
});

describe('signed price snapshot adoption guard', () => {
    it('upgrades only skipped and finalized pushed rows when finalizing a round', async () => {
        const { update } = parts(await capture('setFinalizedPriceSnapshotRound'));
        const guarded = ['price', 'reference_block', 'block_timestamp', 'validator_count',
            'consensus_proof', 'admit_block_btc', 'admit_block_ltc', 'admit_block_doge'];
        assert.match(update, /status\s*=\s*'skipped'\s+OR\s+\(status\s*=\s*'finalized'/);
        assert.match(update, /reference_chain\s*=\s*source_chain/);
        assert.match(update, /consensus_proof\s+LIKE\s+'\[%'/);
        for (const column of guarded) {
            const pattern = new RegExp(column + '\\s*=\\s*IF\\(consensus_round\\s*=\\s*2,\\s*VALUES\\(' +
                column + '\\),\\s*' + column + '\\)');
            assert.match(update, pattern, column);
        }
        assert.match(update, /reference_chain\s*=\s*IF\(consensus_round\s*=\s*2,\s*'BTC'/);
        assert.match(update, /source_chain\s*=\s*IF\(consensus_round\s*=\s*2,\s*'DOGE'/);
        assert.match(update, /source_action_index\s*=\s*IF\(consensus_round\s*=\s*2,\s*NULL/);
        assert.match(update, /push_generation\s*=\s*IF\(consensus_round\s*=\s*2,\s*0/);
        assert.doesNotMatch(update, /\bbatch_block_time\s*=/);
        assert.match(update, /status\s*=\s*IF\(status\s*=\s*'disputed',\s*status,\s*'finalized'\)\s*$/);
    });
});
