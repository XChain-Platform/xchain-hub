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

const sinon = require('sinon');
const { expect } = require('chai');
const proxyquire = require('proxyquire');
const { createMockHub, DB_METHODS } = require('../../../helpers/mockHub');

const CrossChainDexEngine = proxyquire('../../../../src/cross_chain/dex_engine', { axios: { post: sinon.stub() } });

function dexHub() {
    const hub = createMockHub();
    hub.db = { ...DB_METHODS, doQuery: sinon.stub().resolves([]), getChainTip: sinon.stub().resolves(null) };
    hub.hubDbBroadcaster = null;
    hub.capabilitySnapshot = null;
    return hub;
}

function orderPair() {
    return {
        a: {
            kind: 'order', action_index: 1, home_coin: 'LTC', home_network: 'regtest', block_index: 10,
            give_coin: 'LTC', give_tick: 'LTCT', give_amount: '100', give_ownership: 0,
            get_coin: 'DOGE', get_tick: 'DOGT', get_amount: '50', get_ownership: 0, get_address: 'Laddr',
            give_decimals: 8
        },
        b: {
            kind: 'order', action_index: 7, home_coin: 'DOGE', home_network: 'regtest', block_index: 20,
            give_coin: 'DOGE', give_tick: 'DOGT', give_amount: '20', give_ownership: 0,
            get_coin: 'LTC', get_tick: 'LTCT', get_amount: '40', get_ownership: 0, get_address: 'Daddr',
            give_decimals: 8
        }
    };
}

function proposedRow(eng, a, b) {
    const d = eng.tryMatch(a, b);
    return {
        match_id: eng.deriveMatchId(d.lo, d.hi, 100, d.loFilledBefore, d.hiFilledBefore),
        snapshot_block: 100, network: d.network,
        a_chain: d.lo.home_coin, a_action_index: d.lo.action_index, a_kind: d.loKind,
        a_tick: d.lo.give_tick, a_amount: d.loFill, a_filled_before: d.loFilledBefore,
        a_ownership: d.lo.give_ownership, a_payout_addr: d.lo.get_address, a_payout_legs: null,
        b_chain: d.hi.home_coin, b_action_index: d.hi.action_index, b_kind: d.hiKind,
        b_tick: d.hi.give_tick, b_amount: d.hiFill, b_filled_before: d.hiFilledBefore,
        b_ownership: d.hi.give_ownership, b_payout_addr: d.hi.get_address, b_payout_legs: null,
        effective_time: eng.nowSeconds() + 600
    };
}

function followerWithBook() {
    const eng = new CrossChainDexEngine(dexHub());
    const { a, b } = orderPair();
    sinon.stub(eng, 'findOpenOffer').callsFake(async coin => coin === 'DOGE' ? b : a);
    return { eng, row: proposedRow(eng, a, b) };
}

describe('CrossChainDex follower signed field shape', function () {
    afterEach(function () { sinon.restore(); });

    it('co-signs the honest scalar match re-derived from its own book', async function () {
        const { eng, row } = followerWithBook();
        expect(await eng.validateProposedMatch(row)).to.equal(true);
    });

    it('refuses match fields wrapped in arrays that stringify to the signed bytes', async function () {
        for (const field of ['a_payout_addr', 'b_payout_addr', 'a_amount', 'match_id', 'a_tick']) {
            const { eng, row } = followerWithBook();
            const wrapped = Object.assign({}, row, { [field]: [row[field]] });
            expect(eng.canonicalMatch(wrapped, 0), field).to.equal(eng.canonicalMatch(row, 0));
            expect(await eng.validateProposedMatch(wrapped), field).to.equal(false);
        }
    });
});
