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

// getSubmissionsInfo keys each round's submissions by the envelope's self-asserted
// sender. A sender spelled __proto__ must stay an ordinary entry in the served object,
// not replace that object's prototype and vanish from the JSON-RPC answer.
const sinon = require('sinon');
const { expect } = require('chai');
const proxyquire = require('proxyquire');
const { createMockHub } = require('../../../../helpers/mockHub');

let OracleRound = null;

function roundWith(subs) {
    let hub = createMockHub({
        p2pConfig: { ORACLE_EPOCH_START: Date.now() - 1000 * 60000, ORACLE_ROUND_INTERVAL: '60000' }
    });
    hub.db.doQuery = sinon.stub().resolves([]);
    let round = new OracleRound(hub);
    round.submissions.set(7, new Map(subs));
    return round;
}

describe('oracle diagnostics: submission sender keys', function () {
    before(function () {
        this.timeout(30000);
        OracleRound = proxyquire('../../../../../src/oracle/round', {
            './price_fetcher': Object.assign(
                function () { return { fetchPrices: sinon.stub().resolves([]) }; },
                { getCoinPairs: () => ['BTC/USD'] })
        });
    });
    afterEach(function () { sinon.restore(); });

    it('serves a __proto__ sender as an own entry', async function () {
        let hostile = { prices: [], sources: 1, timestamp: 1, pubkey: 'aa' };
        let round = roundWith([['__proto__', hostile], ['ws://a:1', { prices: [], sources: 2, timestamp: 2, pubkey: 'bb' }]]);
        let info = await round.getSubmissionsInfo();
        let served = JSON.parse(JSON.stringify(info.submissions));
        expect(Object.keys(served['7'])).to.have.members(['__proto__', 'ws://a:1']);
        expect(Object.getPrototypeOf(info.submissions[7])).to.equal(Object.prototype);
    });

    it('serves honest senders unchanged', async function () {
        let a = { prices: [], sources: 2, timestamp: 2, pubkey: 'bb' };
        let round = roundWith([['ws://a:1', a]]);
        let info = await round.getSubmissionsInfo();
        expect(info.submissions).to.deep.equal({ 7: { 'ws://a:1': a } });
    });
});
