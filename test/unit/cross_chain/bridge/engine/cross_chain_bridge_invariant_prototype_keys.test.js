/*********************************************************************
 *
 * Copyright © 2025–2026 Dankest, LLC
 * Based on XChain Platform by Dankest, LLC – https://dankest.llc
 *
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * This file is part of XChain Platform. Licensed under the GNU Affero
 * General Public License v3.0 or later; see LICENSE.md. A commercial
 * license (without AGPL source-disclosure terms) is available -
 * contact legal@dankest.llc.
 *
 **********************************************************************
 * The invariant read keys entries by stored tick and chain strings. A tick
 * is free text, so one spelled '__proto__' must stay an ordinary entry and
 * never reach Object.prototype.
 ********************************************************************/

'use strict';

const { expect } = require('chai');

const invariant = require('../../../../../src/cross_chain/bridge/invariant.js');

function fakeEngine(pairs, inflight) {
    return Object.assign(Object.create(invariant), {
        db: {
            getBridgeTransferChainPairs: async () => pairs,
            getInFlightBridgeTransfers: async () => inflight,
            getLatestPolicySeq: async () => 0,
        },
        nativeTick: (t) => t,
        normalizeAmount: (a) => a,
        _pendingInFlight: new Map(),
        _tickOrigin: new Map(),
    });
}

describe('bridge invariant entries with prototype-named keys', function () {
    afterEach(function () {
        delete Object.prototype.BTC;
        delete Object.prototype.in_flight;
    });

    it('keeps a __proto__ tick and chain as own entries without polluting Object.prototype', async function () {
        const engine = fakeEngine(
            [{ tick: '__proto__', src_chain: 'BTC', dest_chain: '__proto__' }],
            [{ tick: '__proto__', dest_chain: '__proto__', amount: '1.00000000' }]);
        const out = await engine.collectInvariantEntries('__proto__', 'regtest', 0);

        expect(Object.prototype).to.not.have.own.property('BTC');
        expect(Object.prototype).to.not.have.own.property('in_flight');
        expect(({}).BTC).to.equal(undefined);
        expect(Object.keys(out)).to.deep.equal(['__proto__']);
        expect(Object.getPrototypeOf(out)).to.equal(Object.prototype);
        expect(Object.keys(out['__proto__'])).to.have.members(['BTC', '__proto__']);
        expect(out['__proto__']['__proto__'].in_flight).to.equal('1');
    });

    it('keys an ordinary tick exactly as before', async function () {
        const engine = fakeEngine([{ tick: 'FUFU', src_chain: 'BTC', dest_chain: 'DOGE' }], []);
        const out = await engine.collectInvariantEntries('FUFU', 'regtest', 0);
        expect(out).to.deep.equal({
            FUFU: {
                BTC:  { escrow: null, supply: null, in_flight: '0', delta: null, finalized_policy_seq: null },
                DOGE: { escrow: null, supply: null, in_flight: '0', delta: null, finalized_policy_seq: null },
            },
        });
    });
});
