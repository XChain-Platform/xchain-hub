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

const { expect } = require('chai');
const bridge = require('../../../src/cross_chain/bridge/validate.js');
const dex = require('../../../src/cross_chain/dex/validate.js');
const relay = require('../../../src/attestation/relay/verify.js');

function wrapped(row, field) {
    return Object.assign({}, row, { [field]: [row[field]] });
}

describe('canonical string field shapes', function () {
    it('rejects bridge scalar fields wrapped in arrays', function () {
        const transfer = {
            transfer_id: 'a', network: 'regtest', src_chain: 'BTC', src_address: 's',
            dest_chain: 'DOGE', dest_address: 'd', tick: 'XCHAIN', amount: '1'
        };
        expect(bridge.signedFieldTypesOk(transfer)).to.equal(true);
        for (const field of Object.keys(transfer)) {
            expect(bridge.signedFieldTypesOk(wrapped(transfer, field)), field).to.equal(false);
        }
    });

    it('rejects DEX scalar and nullable fields wrapped in arrays', function () {
        const match = {
            match_id: 'm', network: 'regtest', a_chain: 'BTC', a_amount: '1',
            a_payout_addr: 'a', b_chain: 'DOGE', b_amount: '2', b_payout_addr: 'b',
            a_kind: 'swap', b_kind: 'swap', a_tick: null, b_tick: 'XCHAIN',
            a_payout_legs: null, b_payout_legs: null
        };
        expect(dex.signedFieldTypesOk(match)).to.equal(true);
        expect(dex.signedFieldTypesOk(wrapped(match, 'a_amount'))).to.equal(false);
        expect(dex.signedFieldTypesOk(Object.assign({}, match, { a_tick: ['XCHAIN'] }))).to.equal(false);
    });

    it('rejects attestation scalar and nullable fields wrapped in arrays', function () {
        const response = {
            phase: 'response', round_id: 'r', request_id: 'q', network: 'regtest',
            origin_chain: 'DOGE', provider_id: 'p', response_hash: 'h', status: 'ok',
            response_payload_b64: null, meta: null
        };
        expect(relay.signedFieldTypesOk(response)).to.equal(true);
        expect(relay.signedFieldTypesOk(wrapped(response, 'status'))).to.equal(false);
        expect(relay.signedFieldTypesOk(Object.assign({}, response, { meta: [''] }))).to.equal(false);
    });
});
