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
 *********************************************************************/

'use strict';

const assert = require('node:assert/strict');
const sinon = require('sinon');
const ConfigParams = require('../../../src/hub/config_params.js');
const { buildSystemRpc } = require('../../../src/api/rpc/system.js');
const { serializeBlob, schemaActive } = require('../../../src/hub/config_blob_schema.js');
const gates = require('../../../src/consensus/gate_registry.js');

function fixture(consensus = false, network = 'mainnet') {
    const hub = new ConfigParams();
    hub.network = network;
    hub.db = { setParams: sinon.stub().resolves() };
    if (consensus) hub.consensus = { propose: sinon.stub().resolves(true) };
    return { hub, rpc: buildSystemRpc({ hub }) };
}

function document(param, value, network = 'mainnet') {
    return { bitcoin: { [network]: { fees: { GAS_PRICE: '5', [param]: value } } } };
}

const badValues = [
    ['extra keys', { unexpected: 1 }],
    ['wrong types', '"text"'],
    ['array', []],
    ['null', null],
    ['boolean', true],
    ['prototype key', '{"__proto__":{"polluted":true}}'],
    ['constructor key', '{"constructor":{"prototype":{"polluted":true}}}'],
    ['oversized input', ' '.repeat(1025)],
    ['deep input', '{"x":'.repeat(60) + '1' + '}'.repeat(60)],
    ['non-JSON', 'not JSON']
];

function registerSchemaShapeTests() {
    it('pins mainnet and regtest activation at zero and arms testnet at BTC 166100', function () {
        assert.deepEqual(gates.get('hub/config_blob_schema.JSON_BLOB_SCHEMA_ACTIVATION'), {
            mainnet: 0,
            'BTC:testnet': 166100,
            'LTC:testnet': 5162100,
            'DOGE:testnet': 68162700,
            testnet: 166100,
            regtest: 0
        });
        for (const network of ['mainnet', 'regtest']) {
            for (const height of [0, null, -1, NaN, 'invalid']) assert.equal(schemaActive(network, height), true);
        }
        assert.equal(schemaActive('testnet', 166099), false);
        assert.equal(schemaActive('testnet', 166100), true);
        assert.equal(schemaActive('testnet', 1000000), true);
    });

    it('accepts every shipped coin schedule and staking policy', function () {
        for (const coin of ['BTC', 'LTC', 'DOGE']) {
            const config = require('../../../src/coins/' + coin + '.js');
            for (const param of ['GAS_SCHEDULE', 'STAKING']) {
                assert.deepEqual(JSON.parse(serializeBlob(param, config[param])), config[param]);
            }
        }
    });

    it('rejects invalid leaf types, ranges and nested unknown keys', function () {
        for (const value of [-1, 0.5, Number.MAX_SAFE_INTEGER + 1, Infinity, NaN, '1', true, {}, []]) {
            assert.throws(() => serializeBlob('GAS_SCHEDULE', { ISSUE: value }));
        }
        for (const value of [
            { COOLDOWN_BLOCKS: 2147483648 }, { ACTIVATION_DELAY_BLOCKS: -1 },
            { CAPABILITIES: { unknown: {} } }, { CAPABILITIES: { price: { MIN_STAKE: 5 } } },
            { CAPABILITIES: { price: { MIN_STAKE: '1e3' } } },
            { CAPABILITIES: { price: { MIN_STAKE: '0.000000001' } } },
            { CAPABILITIES: { price: { MIN_STAKE: '10000000000000000' } } },
            { CAPABILITIES: { price: { SLASH: { BOUNTY_BPS: 10001 } } } },
            JSON.parse('{"CAPABILITIES":{"price":{"SLASH":{"constructor":{}}}}}')
        ]) assert.throws(() => serializeBlob('STAKING', value));
    });
}

function registerApplyScopeTests() {
    it('preserves legacy peer apply on testnet below its activation while RPC input is validated', async function () {
        const { hub, rpc } = fixture(false, 'testnet');
        const config = document('GAS_SCHEDULE', 'not JSON', 'testnet');
        await hub.applyConfig(config, 166099);
        assert.equal(hub.db.setParams.callCount, 1);
        hub.db.setParams.resetHistory();
        assert.ok((await rpc.updateconfig({ config })).error);
        assert.equal(hub.db.setParams.callCount, 0);
    });

    it('validates peer apply on testnet at and above its activation', async function () {
        const { hub } = fixture(false, 'testnet');
        const config = document('GAS_SCHEDULE', 'not JSON', 'testnet');
        await assert.rejects(hub.applyConfig(config, 166100));
        assert.equal(hub.db.setParams.callCount, 0);
    });

    it('uses the hub network rather than an attacker supplied config label for apply', async function () {
        const { hub } = fixture();
        await assert.rejects(hub.applyConfig(document('GAS_SCHEDULE', 'not JSON', 'testnet')));
        assert.equal(hub.db.setParams.callCount, 0);
    });

    it('bounds validation of deeply nested object input before serialization', function () {
        let value = {};
        for (let i = 0; i < 10000; i++) value = { ISSUE: value };
        assert.throws(() => serializeBlob('GAS_SCHEDULE', value), /Invalid config blob value/);
    });
}

function registerUpdateConfigTests() {
    for (const param of ['GAS_SCHEDULE', 'STAKING']) {
        for (const [label, value] of badValues) {
            it('updateconfig rejects ' + param + ' ' + label + ' without writing or proposing', async function () {
                for (const consensus of [false, true]) {
                    const { hub, rpc } = fixture(consensus);
                    const config = document(param, value);
                    config.bitcoin.mainnet.decoder = { port: '8080' };
                    const result = await rpc.updateconfig({ config });
                    assert.ok(result.error, JSON.stringify(result));
                    assert.equal(hub.db.setParams.callCount, 0);
                    if (consensus) assert.equal(hub.consensus.propose.callCount, 0);
                }
            });
        }
    }

    it('refuses invalid blobs on direct mainnet apply before any row is stored', async function () {
        const { hub } = fixture();
        await assert.rejects(hub.applyConfig(document('GAS_SCHEDULE', { ISSUE: '100' })));
        assert.equal(hub.db.setParams.callCount, 0);
    });

    it('accepts partial schedules and staking policy objects and JSON strings', async function () {
        for (const [param, value] of [
            ['GAS_SCHEDULE', { ISSUE: 100000, VM_COMPUTATION: 0 }],
            ['STAKING', { COOLDOWN_BLOCKS: 1000, CAPABILITIES: {
                price: { MIN_STAKE: '1000.00000000', SLASH: {
                    BOUNTY_BPS: 500, BOUNTY_FLOOR: '50.00000000', BOUNTY_CAP: '1000.00000000'
                } }
            } }]
        ]) {
            for (const blob of [value, JSON.stringify(value)]) {
                const { hub, rpc } = fixture();
                assert.deepEqual(await rpc.updateconfig({ config: document(param, blob) }), { status: 'success' });
                const row = hub.db.setParams.firstCall.args[0].find(item => item.paramName === param);
                assert.deepEqual(JSON.parse(row.paramValue), value);
            }
        }
    });
}

describe('JSON config blob schemas', function () {
    registerSchemaShapeTests();
    registerApplyScopeTests();
    registerUpdateConfigTests();
});
