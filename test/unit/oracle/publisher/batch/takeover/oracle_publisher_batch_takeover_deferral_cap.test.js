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
const options = require('../../../../../../src/oracle/publisher/options.js');
const takeover = require('../../../../../../src/oracle/publisher/takeover.js');

describe('OraclePublisher takeover ambiguity deferral cap', function () {
    afterEach(function () { sinon.restore(); });

    it('stops refreshed evidence at the ceiling measured from first sight', function () {
        const publisher = {};
        options.initTakeoverState.call(publisher, {
            ORACLE_PUBLISH_FAILOVER_WINDOW_BLOCKS: '2',
            ORACLE_PUBLISH_BLOCK_MS: '1000'
        });
        Object.assign(publisher, takeover);
        publisher.rearmTakeover = sinon.stub();
        let now = 100000;
        sinon.stub(Date, 'now').callsFake(() => now);
        publisher.takeoverAmbiguityAt = () => Date.now() - 10;

        expect(publisher.takeoverDeferredForAmbiguity(1, 6, 11)).to.equal(true);
        now += publisher.takeoverAmbiguousMaxDeferMs + 1;
        expect(publisher.takeoverDeferredForAmbiguity(1, 6, 11)).to.equal(false);
        expect(publisher.takeoverDeferralCapped).to.equal(1);
        expect(publisher.ambiguityFirstSeen.has(1)).to.equal(false);
    });

    it('takes over once evidence refreshed every half cooldown passes twice the cooldown', function () {
        const publisher = {};
        options.initTakeoverState.call(publisher, {
            ORACLE_PUBLISH_FAILOVER_WINDOW_BLOCKS: '2',
            ORACLE_PUBLISH_BLOCK_MS: '1000'
        });
        Object.assign(publisher, takeover);
        publisher.rearmTakeover = sinon.stub();
        expect(publisher.takeoverAmbiguousCooldownMs).to.equal(2000);
        let now = 100000;
        sinon.stub(Date, 'now').callsFake(() => now);
        publisher.takeoverAmbiguityAt = () => Date.now() - 10;

        const decisions = [];
        for (let step = 0; step < 5; step++) {
            decisions.push(publisher.takeoverDeferredForAmbiguity(1, 6, 11));
            now += 1000;
        }
        expect(decisions).to.deep.equal([true, true, true, true, false]);
        expect(publisher.takeoverDeferralCapped).to.equal(1);
    });
});
