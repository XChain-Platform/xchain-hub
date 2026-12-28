/*********************************************************************
 *
 * Copyright © 2025-2026 Dankest, LLC
 * Based on XChain Platform by Dankest, LLC - https://dankest.llc
 *
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * This file is part of XChain Platform. Licensed under the GNU Affero
 * General Public License v3.0 or later; see LICENSE.md.
 *
 **********************************************************************
 *
 * The end of the Bitcoin-answer era on the hub side: a request is chain era only
 * when start <= its BTC block < end, and the missing-BTC-route warning stays armed
 * for the requests made before that end. On mainnet neither row is armed.
 *
 ********************************************************************/

'use strict';

const assert = require('assert');

const era = require('../../../src/attestation/response_mirror_era.js');
const readiness = require('../../../src/attestation/publisher/chain_era_readiness.js');
const gateRegistry = require('../../../src/consensus/gate_registry');

const END = 169121;

describe('ATTEST Bitcoin-answer era end (hub)', function () {

    it('serves a BTC testnet request on the chain only from the start to below the end', function () {
        const cases = [[166299, false], [166300, true], [169120, true], [169121, false], [400000, false]];
        for (const [block, chain] of cases) {
            assert.strictEqual(era.isChainEraRequest('testnet', block), chain, String(block));
        }
        assert.strictEqual(era.isMirrorEraRequest('testnet', END), true);
        assert.strictEqual(era.isMirrorEraRequest('testnet', 400000), true);
        assert.strictEqual(era.isMirrorEraRequest('testnet', END - 1), false);
    });

    it('leaves both the start and the end unarmed on mainnet', function () {
        for (const key of [era.ATTEST_CHAIN_RESPONSE_KEY, era.ATTEST_CHAIN_RESPONSE_END_KEY]) {
            const row = gateRegistry.get(key);
            assert.strictEqual(row.mainnet, gateRegistry.UNARMED, key + ' mainnet');
            assert.strictEqual(row['BTC:mainnet'], gateRegistry.UNARMED, key + ' BTC:mainnet');
        }
        for (const block of [981500, 982271, 982272, 1100000]) {
            assert.strictEqual(era.isChainEraRequest('mainnet', block), false, 'mainnet ' + block);
        }
        assert.strictEqual(gateRegistry.get(era.ATTEST_CHAIN_RESPONSE_END_KEY)['BTC:testnet'], END);
    });

    it('keeps regtest on the chain era with no end', function () {
        for (const block of [0, END, 1100000]) {
            assert.strictEqual(era.isChainEraRequest('regtest', block), true, 'regtest ' + block);
        }
    });

    it('keeps the BTC route check armed on testnet after the end', function () {
        const armed = (network) => readiness.chainEraArmed.call({ hub: { network } });
        assert.strictEqual(era.isChainEraRequest('testnet', gateRegistry.UNARMED - 1), false);
        assert.strictEqual(armed('testnet'), true);
        assert.strictEqual(armed('regtest'), true);
        assert.strictEqual(armed('mainnet'), false);
    });
});
