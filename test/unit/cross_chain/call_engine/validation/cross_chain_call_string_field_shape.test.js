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

const crypto = require('node:crypto');
const { expect } = require('chai');
const validate = require('../../../../../src/cross_chain/call/validate.js');

const CALL_ID = 'c'.repeat(64);
const sha256 = value => crypto.createHash('sha256').update(String(value), 'utf8').digest('hex');

function dispatchRow(overrides) {
    return Object.assign({
        call_id: CALL_ID, round_id: 'round', phase: 'dispatch', network: 'regtest',
        source_chain: 'BTC', target_chain: 'DOGE', snapshot_block: 100,
        source_action_index: 41, source_contract_index: 5, target_contract_index: 9,
        method: 'onArrival', params_json: '["x"]', gas_limit: 50000, cross_hops: 1,
        effective_time: 2000, push_generation: 0
    }, overrides);
}

function validator() {
    return Object.assign({}, validate, {
        roundId: () => 'round',
        nowSeconds: () => 1900,
        resolveSnapshotBlock: async () => 100,
        checkProposedAdmission: async () => true,
        confirmations: { BTC: 1 },
        indexerCall: async () => ({ exists: true, latest_block_index: 100, network: 'regtest', call: {
            action_index: 41, block_index: 100, source_contract_index: 5, target_chain: 'DOGE',
            target_contract_index: 9, method: 'onArrival', params_json: '["x"]', gas_limit: 50000,
            cross_hops: 1, request_status: 'pending', push_generation: 0
        } }),
        sha256
    });
}

describe('CrossChainCall signed string field shape', function () {
    it('accepts the honest scalar dispatch row', async function () {
        expect(await validator().validateProposedMatch(dispatchRow())).to.equal(true);
    });

    it('rejects array-wrapped fields that stringify to the signed scalar', async function () {
        for (const [field, value] of [
            ['call_id', [CALL_ID]], ['round_id', ['round']], ['network', ['regtest']],
            ['method', ['onArrival']], ['params_json', ['["x"]']]
        ]) {
            expect(await validator().validateProposedMatch(dispatchRow({ [field]: value })), field)
                .to.equal(false);
        }
    });

    it('rejects array-wrapped result fields and permits a null payload', function () {
        const base = dispatchRow({ phase: 'result', result_status: 'ok', return_payload_b64: null });
        expect(validator().signedFieldTypesOk(base)).to.equal(true);
        expect(validator().signedFieldTypesOk(Object.assign({}, base, { result_status: ['ok'] }))).to.equal(false);
        expect(validator().signedFieldTypesOk(Object.assign({}, base, { return_payload_b64: ['YWJj'] }))).to.equal(false);
    });
});
