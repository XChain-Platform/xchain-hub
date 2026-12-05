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
        expect(row).to.deep.equal({ mainnet: registry.UNARMED, testnet: registry.UNARMED, regtest: 0 });
        expect(gate.isRewardRowBindingActive('mainnet', 100)).to.equal(false);
        expect(gate.isRewardRowBindingActive('testnet', 100)).to.equal(false);
        expect(gate.isRewardRowBindingActive('mainnet', registry.UNARMED + 1)).to.equal(false);
        expect(gate.isRewardRowBindingActive('testnet', registry.UNARMED + 1)).to.equal(false);
        expect(gate.isRewardRowBindingActive('regtest', 0)).to.equal(true);
    });
});
