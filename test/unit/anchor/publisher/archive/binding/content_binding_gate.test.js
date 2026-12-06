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

const assert = require('assert');
const sinon = require('sinon');

const registry = require('../../../../../../src/consensus/gate_registry.js');
const gate = require('../../../../../../src/anchor/publisher/archive/content_binding/content_binding_gate.js');

describe('archive v1 content binding gate', function () {
    afterEach(function () {
        sinon.restore();
    });

    it('reads the hub-only row at the checkpoint BTC snapshot height', function () {
        const activeAt = sinon.stub(registry, 'activeAt').returns(true);

        assert.strictEqual(gate.v1ArchiveContentBindingActive(42, 'regtest'), true);
        assert.deepStrictEqual(activeAt.args, [[
            gate.V1_ARCHIVE_CONTENT_BINDING_GATE, 'regtest', 'BTC', 42, null
        ]]);
    });

    it('keeps public networks unarmed and exercises the rule on regtest', function () {
        assert.strictEqual(gate.v1ArchiveContentBindingActive(1, 'mainnet'), true);
        assert.strictEqual(gate.v1ArchiveContentBindingActive(165449, 'testnet'), false);
        assert.strictEqual(gate.v1ArchiveContentBindingActive(165450, 'testnet'), true);
        assert.strictEqual(gate.v1ArchiveContentBindingActive(0, 'regtest'), true);
    });

    it('does not read the registry for an invalid snapshot height', function () {
        const activeAt = sinon.stub(registry, 'activeAt');

        for(const height of [-1, 1.5, NaN, null, '42'])
            assert.strictEqual(gate.v1ArchiveContentBindingActive(height, 'regtest'), false);
        assert.strictEqual(activeAt.called, false);
    });
});
