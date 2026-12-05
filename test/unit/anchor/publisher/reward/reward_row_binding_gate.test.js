'use strict';

// Copyright © 2025–2026 Dankest, LLC
// Based on XChain Platform by Dankest, LLC – https://dankest.llc
//
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// This file is part of XChain Platform. Licensed under the GNU Affero
// General Public License v3.0 or later; see LICENSE.md. A commercial
// license (without AGPL source-disclosure terms) is available -
// contact legal@dankest.llc.

const { expect } = require('chai');
const registry = require('../../../../../src/consensus/gate_registry.js');
const gate = require('../../../../../src/anchor/publisher/reward/row_binding_gate.js');

describe('federated reward row binding gate', function () {
    it('is parked on public networks and armed on regtest', function () {
        const row = registry.get(gate.REWARD_ROW_BINDING_ACTIVATION);
        expect(row).to.deep.equal({
            mainnet: 0,
            'BTC:testnet': 165210,
            'LTC:testnet': 5133800,
            'DOGE:testnet': 68146200,
            testnet: 165210,
            regtest: 0
        });
        expect(gate.isRewardRowBindingActive('mainnet', 1)).to.equal(true);
        expect(gate.isRewardRowBindingActive('testnet', 165209)).to.equal(false);
        expect(gate.isRewardRowBindingActive('testnet', 165210)).to.equal(true);
        expect(gate.isRewardRowBindingActive('regtest', 0)).to.equal(true);
    });
});
