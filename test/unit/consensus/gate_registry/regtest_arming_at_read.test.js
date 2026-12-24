'use strict';

// Copyright © 2025-2026 Dankest, LLC
// Based on XChain Platform by Dankest, LLC - https://dankest.llc
//
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// This file is part of XChain Platform. Licensed under the GNU Affero
// General Public License v3.0 or later; see LICENSE.md. A commercial
// license (without AGPL source-disclosure terms) is available -
// contact legal@dankest.llc.

// Regtest arming is applied when a row is READ, not when it is registered
// (activation-registry D78). The registry loaded below is the shared instance
// every suite holds; the environment is changed AFTER it loaded and every read
// path (get, copy, rows, activeAt) must follow it, with no purge of any module.
// That is what lets a test set the variable and re-require an activation module
// to see the armed table, exactly as the module's own literal behaved.
//
// The hub's copy of xchain-indexer's test/unit/protocol_changes/
// regtest_arming_at_read.test.js: the entry is src/consensus/gate_registry.js,
// the queue and the core sit under src/consensus/gate_registry/, and the
// committed row is read off the core's singleton because the hub entry does
// not re-export it.

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const registry = require('../../../../src/consensus/gate_registry.js');
const { REGTEST_ARMING } = require('../../../../src/consensus/gate_registry/shared_rows.js');
const core = require('../../../../src/consensus/gate_registry/core.js');
const hubConfig = require('../../../../src/config.js');
const { siblingCheckout, skipOrFail } = require('../../../helpers/sibling_checkout.js');

const { createRegistry } = core;

const KEY = 'rollcall_activation.ROLLCALL_ACTIVATION';
const ENV = 'XC_ROLLCALL_REGTEST_ACTIVATION';
const SHARED_ROWS_DIR = path.resolve(__dirname, '../../../../src/consensus/gate_registry');
const INDEXER_DIR = process.env.XCHAIN_INDEXER_DIR || path.resolve(__dirname, '../../../../../xchain-indexer');
const INDEXER_SHARED_ROWS_DIR = path.join(INDEXER_DIR, 'src', 'protocol_changes');
const CANONICAL_SHARED_ROWS_SHA256 = Object.freeze({
    'shared_rows.js': 'f76b237d538fe519e51c83501c5568ca113e715a709c33dea641998b4a1d1845',
    'shared_rows_1.js': '9f5e50407eb9e3a13785c7f15e716e50849fdff1be853ed3080904e1d90e7267',
    'shared_rows_2.js': 'f9a773b6b9b343b9774bc13bd9a4d62c08235a9bec1e1511bb423ef4aa6a54c4',
    'shared_rows_3.js': '383eb2c9428da240376f2c2045f327fa606f64754a70bab3d5d759ba5e6b3c84',
    'shared_rows_4.js': '08ac0daf9b23d58149f066f4e1ee7817ab3a4237f44a2ced6c42e1d30a359356',
    'shared_rows_5.js': '44da78ffde884081eaa3ab5b7a388d66ef537c988210b31ff46e7158cad4bb35',
    'shared_rows_6.js': 'c6bf0e8f9f564c1ad699aa5f265f158a19a60830c16d04522bec9dc1de63429a',
});

function sha256(bytes) {
    return crypto.createHash('sha256').update(bytes).digest('hex');
}

const ATTEST_BATCH_HEAD_KEY = 'stateHash.ATTEST_BATCH_HEAD_STATE_HASH_ACTIVATION';

function withEnv(value, fn) {
    const saved = process.env[ENV];
    try {
        if (value === undefined) delete process.env[ENV];
        else process.env[ENV] = value;
        return fn();
    } finally {
        if (saved === undefined) delete process.env[ENV];
        else process.env[ENV] = saved;
    }
}

function rowOf(key) {
    const hit = registry.rows().find(([k]) => k === key);
    return hit ? hit[1] : undefined;
}

// The testnet chain heights are read off the registry, so a re-slide of the
// cut height needs no edit here. The bare testnet key stays dark: only a
// chain-keyed read reaches the armed height.
function assertAttestBatchHeadRow() {
    const row = registry.get(ATTEST_BATCH_HEAD_KEY);

    // Mainnet arms per chain above its genesis dump block, with no bare fallback.
    assert.strictEqual(row.mainnet, undefined);
    for (const [coin, height] of Object.entries({ BTC: 980201, LTC: 3154250, DOGE: 6498501 })) {
        assert.strictEqual(row[coin + ':mainnet'], height, coin);
        assert.strictEqual(registry.activeAt(ATTEST_BATCH_HEAD_KEY, 'mainnet', coin, height - 1, 0), false, coin);
        assert.strictEqual(registry.activeAt(ATTEST_BATCH_HEAD_KEY, 'mainnet', coin, height, 0), true, coin);
    }
    assert.strictEqual(row.testnet, registry.UNARMED);
    assert.strictEqual(row.regtest, 0);
    assert.strictEqual(registry.activeAt(ATTEST_BATCH_HEAD_KEY, 'mainnet', null, 0, 0), false);
    assert.strictEqual(registry.activeAt(ATTEST_BATCH_HEAD_KEY, 'testnet', null, 0, 0), false);
    assert.strictEqual(registry.activeAt(ATTEST_BATCH_HEAD_KEY, 'regtest', null, 0, 0), true);
    for (const coin of ['BTC', 'LTC', 'DOGE']) {
        const armed = row[coin + ':testnet'];
        assert.ok(Number.isSafeInteger(armed) && armed > 1 && armed < registry.UNARMED, coin);
        assert.strictEqual(registry.activeAt(ATTEST_BATCH_HEAD_KEY, 'testnet', coin, 1, 0), false, coin);
        assert.strictEqual(registry.activeAt(ATTEST_BATCH_HEAD_KEY, 'testnet', coin, armed - 1, 0), false, coin);
        assert.strictEqual(registry.activeAt(ATTEST_BATCH_HEAD_KEY, 'testnet', coin, armed, 0), true, coin);
    }
}

describe('gate_registry: regtest arming is applied at READ time @regression @tier1', function () {
    let committed;
    before(function () {
        assert.strictEqual(REGTEST_ARMING[KEY].env, ENV, 'the row under test is the one the env variable arms');
        committed = withEnv(undefined, () => registry.get(KEY));
        assert.strictEqual(committed.regtest, null, 'the committed regtest entry is UNPINNED (the block literal)');
    });

    it('the entry arms from the live process environment, which config.env() hands back by reference', function () {
        assert.strictEqual(hubConfig.env(), process.env);
    });

    it('get() reads the armed height once the variable is set after the registry loaded', function () {
        withEnv('armed', () => {
            assert.strictEqual(registry.get(KEY).regtest, 0);
            assert.ok(Object.isFrozen(registry.get(KEY)), 'the armed reading is frozen like the committed row');
            assert.strictEqual(registry.get(KEY).mainnet, committed.mainnet, 'only the regtest entry moves');
            assert.strictEqual(registry.get(KEY).testnet, committed.testnet, 'only the regtest entry moves');
        });
        withEnv('12', () => assert.strictEqual(registry.get(KEY).regtest, 12));
    });

    it('unset reads the committed value again, and the stored row never moved', function () {
        withEnv('armed', () => assert.strictEqual(registry.get(KEY).regtest, 0));
        withEnv(undefined, () => {
            assert.strictEqual(registry.get(KEY).regtest, null);
            assert.strictEqual(registry.get(KEY), committed, 'the bare reading is the stored row itself');
        });
        assert.strictEqual(core.registry.entries.get(KEY).value.regtest, null, 'registration stored the committed table');
    });

    it('copy(), rows() and activeAt() follow the same reading', function () {
        withEnv('armed', () => {
            assert.strictEqual(registry.copy(KEY).regtest, 0);
            assert.strictEqual(rowOf(KEY).regtest, 0);
            assert.strictEqual(registry.activeAt(KEY, 'regtest', null, 0, 0), true);
        });
        withEnv(undefined, () => {
            assert.strictEqual(registry.copy(KEY).regtest, null);
            assert.strictEqual(rowOf(KEY).regtest, null);
            assert.strictEqual(registry.activeAt(KEY, 'regtest', null, 0, 0), false);
        });
    });

    it('keeps the attest batch-head gate active on mainnet, armed per testnet chain, and active at regtest genesis', assertAttestBatchHeadRow);

});

describe('gate_registry: regtest arming at read, the edges @regression @tier1', function () {
    it('pins every shared row file to the indexer canonical bytes', function () {
        for (const [name, expected] of Object.entries(CANONICAL_SHARED_ROWS_SHA256)) {
            assert.strictEqual(sha256(fs.readFileSync(path.join(SHARED_ROWS_DIR, name))), expected, name);
        }
    });

    it('matches the available indexer canonical files byte for byte', function () {
        const firstCanonical = path.join(INDEXER_SHARED_ROWS_DIR, 'shared_rows.js');
        if (!skipOrFail(this, siblingCheckout(__dirname, firstCanonical), 'the indexer shared row canonical')) return;
        for (const name of Object.keys(CANONICAL_SHARED_ROWS_SHA256)) {
            const local = fs.readFileSync(path.join(SHARED_ROWS_DIR, name));
            const canonical = fs.readFileSync(path.join(INDEXER_SHARED_ROWS_DIR, name));
            assert.ok(local.equals(canonical), name + ' differs from the indexer canonical');
        }
    });

    it('a refused value reads INERT, as regtestHeight says, and warns once per value', async function () {
        const seen = [];
        const onWarning = (w) => { if (w.name === 'RegtestArmingWarning') seen.push(w.message); };
        process.on('warning', onWarning);
        try {
            withEnv('bogus', () => {
                assert.strictEqual(registry.get(KEY).regtest, null);
                assert.strictEqual(registry.get(KEY).regtest, null);
            });
            // process.emitWarning delivers on the next tick.
            await new Promise((resolve) => setImmediate(resolve));
            assert.strictEqual(seen.length, 1, 'one warning for two reads of the same refused value');
            assert.match(seen[0], /XC_ROLLCALL_REGTEST_ACTIVATION="bogus"/);
        } finally {
            process.removeListener('warning', onWarning);
        }
    });

    it('a row outside REGTEST_ARMING is untouched by the environment', function () {
        const key = 'rollcall_activation.ROLLCALL_INTERVAL_BLOCKS';
        const bare = withEnv(undefined, () => registry.get(key));
        withEnv('armed', () => assert.strictEqual(registry.get(key), bare));
    });

    it('a registry with no overlay installed reads its committed rows', function () {
        const r = createRegistry();
        r.addGate('stem.X', 'height', { mainnet: 1, regtest: null });
        assert.strictEqual(r.get('stem.X').regtest, null);
        assert.throws(() => r.setReadOverlay('not a function'), /expected a function/);
        r.setReadOverlay((key, value) => (key === 'stem.X' ? Object.freeze(Object.assign({}, value, { regtest: 7 })) : value));
        assert.strictEqual(r.get('stem.X').regtest, 7);
        assert.strictEqual(r.rows()[0][1].regtest, 7);
        assert.strictEqual(r.activeAt('stem.X', 'regtest', null, 7, 0), true);
    });
});

const CHAIN_KEY = 'attest_chain_response_activation.ATTEST_CHAIN_RESPONSE_ACTIVATION';
const CHAIN_ENV = 'XC_ATTEST_CHAIN_RESPONSE_REGTEST_ACTIVATION';
const era = require('../../../../src/attestation/response_mirror_era.js');

function withChainEnv(value, fn) {
    const saved = process.env[CHAIN_ENV];
    try {
        if (value === undefined) delete process.env[CHAIN_ENV];
        else process.env[CHAIN_ENV] = value;
        return fn();
    } finally {
        if (saved === undefined) delete process.env[CHAIN_ENV];
        else process.env[CHAIN_ENV] = saved;
    }
}

// ATTEST v7 binds from regtest genesis; a venue keeps the mirror path by moving the entry above its blocks.
describe('gate_registry: regtest arming of the ATTEST chain-response gate @regression @tier1', function () {
    it('arms only the bare regtest entry, from its own variable', function () {
        const rule = REGTEST_ARMING[CHAIN_KEY];
        assert.deepStrictEqual({ env: rule.env, armedHeight: rule.armedHeight, keys: rule.keys },
            { env: CHAIN_ENV, armedHeight: 0, keys: ['regtest'] });
    });

    it('reads the committed 0 when the variable is unset, so a request at genesis is chain era', function () {
        withChainEnv(undefined, () => {
            assert.strictEqual(registry.get(CHAIN_KEY).regtest, 0);
            assert.strictEqual(era.isChainEraRequest('regtest', 0), true);
            assert.strictEqual(era.isMirrorEraRequest('regtest', 100), false);
        });
    });

    it('moves the regtest entry to the venue height, so the hub serves requests below it from the mirror', function () {
        const committed = withChainEnv(undefined, () => registry.get(CHAIN_KEY));
        withChainEnv('500', () => {
            const row = registry.get(CHAIN_KEY);
            assert.strictEqual(row.regtest, 500);
            assert.strictEqual(era.isChainEraRequest('regtest', 499), false);
            assert.strictEqual(era.isChainEraRequest('regtest', 500), true);
            for (const k of ['mainnet', 'testnet', 'BTC:mainnet', 'BTC:testnet']) {
                assert.strictEqual(row[k], committed[k], k + ' does not move');
            }
        });
        withChainEnv('9999999999', () => assert.strictEqual(era.isMirrorEraRequest('regtest', 5000000), true));
    });

    it('keeps the committed 0 for off and armed, since only a height moves a row armed at genesis', function () {
        for (const value of ['off', 'armed', '']) {
            withChainEnv(value, () => assert.strictEqual(registry.get(CHAIN_KEY).regtest, 0, JSON.stringify(value)));
        }
    });

    it('reads the same row as the sibling indexer registry under every venue value', function () {
        const entry = path.join(INDEXER_DIR, 'src', 'protocol_changes.js');
        if (!skipOrFail(this, siblingCheckout(__dirname, entry), 'the indexer gate registry')) return;
        const indexerRegistry = require(entry);
        for (const value of [undefined, '500', '9999999999', 'off']) {
            withChainEnv(value, () => {
                assert.deepStrictEqual(registry.get(CHAIN_KEY), indexerRegistry.get(CHAIN_KEY), String(value));
                for (const height of [0, 499, 500, 5000000]) {
                    assert.strictEqual(registry.activeAt(CHAIN_KEY, 'regtest', 'BTC', height, null),
                        indexerRegistry.activeAt(CHAIN_KEY, 'regtest', 'BTC', height, null), String(value) + '@' + height);
                }
            });
        }
    });
});
