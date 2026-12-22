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

// A proposed or synced XCALL row names its own phase, and the phase picks the signed
// field lists. An inherited Object.prototype name must read as an unknown phase and
// refuse the row, never resolve to a function that the field checks then throw on.
const { expect } = require('chai');
const validate = require('../../../../../src/cross_chain/call/validate.js');

const CALL_ID = 'c'.repeat(64);
const INHERITED = ['constructor', 'toString', '__proto__', 'hasOwnProperty', 'valueOf'];

function dispatchRow(overrides) {
    return Object.assign({
        call_id: CALL_ID, round_id: 'round', phase: 'dispatch', network: 'regtest',
        source_chain: 'BTC', target_chain: 'DOGE', snapshot_block: 100,
        source_action_index: 41, source_contract_index: 5, target_contract_index: 9,
        method: 'onArrival', params_json: '["x"]', gas_limit: 50000, cross_hops: 1,
        effective_time: 2000, push_generation: 0
    }, overrides);
}

function validator(overrides) {
    return Object.assign({}, validate, {
        roundId: () => 'round',
        nowSeconds: () => 1900,
        resolveSnapshotBlock: async () => 100,
        checkProposedAdmission: async () => true,
        confirmations: { BTC: 1 },
        indexerCall: async () => ({ exists: false })
    }, overrides);
}

describe('CrossChainCall inherited phase names', function () {
    it('signedFieldTypesOk refuses an inherited phase without throwing', function () {
        for (const phase of INHERITED) {
            let ok;
            expect(() => { ok = validator().signedFieldTypesOk(dispatchRow({ phase })); }, phase).to.not.throw();
            expect(ok, phase).to.equal(false);
        }
    });

    it('validateProposedMatch refuses an inherited phase', async function () {
        for (const phase of INHERITED) {
            expect(await validator().validateProposedMatch(dispatchRow({ phase })), phase).to.equal(false);
        }
    });

    it('the integer spelling check refuses an inherited phase on its own', async function () {
        const v = validator({ signedFieldTypesOk: () => true });
        for (const phase of INHERITED) {
            expect(await v.validateProposedMatch(dispatchRow({ phase })), phase).to.equal(false);
        }
    });

    it('still passes the honest dispatch and result phases through the shape check', function () {
        expect(validator().signedFieldTypesOk(dispatchRow())).to.equal(true);
        expect(validator().signedFieldTypesOk(dispatchRow({
            phase: 'result', result_status: 'ok', return_payload_b64: null
        }))).to.equal(true);
    });
});
