'use strict';

/*********************************************************************
 *
 * Copyright © 2025-2026 Dankest, LLC
 * Based on XChain Platform by Dankest, LLC - https://dankest.llc
 *
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * This file is part of XChain Platform. Licensed under the GNU Affero
 * General Public License v3.0 or later; see LICENSE.md. A commercial
 * license (without AGPL source-disclosure terms) is available -
 * contact legal@dankest.llc.
 *
 ********************************************************************/

const assert = require('node:assert/strict');
const registry = require('../../../../src/consensus/gate_registry.js');

const RELEASE_ROW = {
    mainnet: 0,
    'BTC:testnet': 165450,
    'LTC:testnet': 5155700,
    'DOGE:testnet': 68153400,
    testnet: 165450,
    regtest: 0,
};

const GATES = [
    'oracle/consensus/round_time_gate.STRICT_WIRE_ROUND_TIME_ACTIVATION',
    'anchor/publisher/archive/content_binding/content_binding_gate.V1_ARCHIVE_CONTENT_BINDING_ACTIVATION',
    'oracle/batch_signer/slot_claim.BATCH_SLOT_CLAIM_ACTIVATION',
    'anchor/publisher/reward/row_binding_gate.REWARD_ROW_BINDING_ACTIVATION',
    'revive_discriminator_activation.REVIVE_DISCRIMINATOR_ACTIVATION',
];

describe('release gate arming', function(){
    it('registers PBFT certified-view admission armed on testnet at BTC 166100', function(){
        const key = 'consensus/pbft/future_view_activation.PBFT_CERTIFIED_VIEW_ACTIVATION';
        assert.deepEqual(registry.get(key), {
            mainnet: 0,
            'BTC:testnet': 166100,
            'LTC:testnet': 5162100,
            'DOGE:testnet': 68162700,
            testnet: 166100,
            regtest: 0,
        });
        assert.equal(registry.activeAt(key, 'mainnet', null, 0, null), true);
        assert.equal(registry.activeAt(key, 'testnet', null, 166099, null), false);
        assert.equal(registry.activeAt(key, 'testnet', null, 166100, null), true);
        assert.equal(registry.activeAt(key, 'regtest', null, 0, null), true);
    });
    for(const key of GATES){
        it('arms ' + key + ' at the release boundaries', function(){
            assert.deepEqual(registry.get(key), RELEASE_ROW);
            assert.equal(registry.activeAt(key, 'mainnet', 'BTC', 1, null), true);
            assert.equal(registry.activeAt(key, 'testnet', 'BTC', 165449, null), false);
            assert.equal(registry.activeAt(key, 'testnet', 'BTC', 165450, null), true);
        });
    }
});
