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

const sinon = require('sinon');
const { expect } = require('chai');
const OracleConsensus = require('../../../../../src/oracle/consensus.js');
const { createMockHub } = require('../../../../helpers/mockHub.js');

function buildConsensus(schedule) {
    const hub = createMockHub();
    hub._peerManager.validatorPubkeys = new Set();
    const oracleRound = Object.assign({ getSubmissions: () => new Map() }, schedule);
    const consensus = new OracleConsensus(hub, oracleRound);
    consensus.isKnownSender = () => true;
    return consensus;
}

function proposal(consensus, round) {
    const prices = [{ coinPair: 'BTC/USD', price: '1.00000000' }];
    return { sender: 'peer', data: {
        round, prices, digest: consensus.digest(round, prices), btcBlockHeight: 100
    } };
}

describe('OracleConsensus PROPOSE round band', function () {
    afterEach(function () { sinon.restore(); });

    it('drops a round above the local schedule before height work', async function () {
        sinon.stub(Date, 'now').returns(100000);
        const consensus = buildConsensus({ epochStart: 0, roundInterval: 1000 });
        const bounded = sinon.stub(consensus, 'boundedProposeHeight').resolves(null);
        await consensus.handlePropose(proposal(consensus, 103));
        expect(bounded.called).to.equal(false);
        expect(consensus.implausibleProposeRounds).to.equal(1);
        expect(consensus.lastImplausibleProposeRound).to.equal(103);
    });

    it('fails open when the local schedule cannot be resolved', async function () {
        const consensus = buildConsensus({});
        const bounded = sinon.stub(consensus, 'boundedProposeHeight').resolves(null);
        await consensus.handlePropose(proposal(consensus, 1000000));
        expect(bounded.calledOnce).to.equal(true);
        expect(consensus.implausibleProposeRounds).to.equal(undefined);
    });

    it('refuses an out-of-band round at the storage backstop', async function () {
        sinon.stub(Date, 'now').returns(100000);
        const consensus = buildConsensus({ epochStart: 0, roundInterval: 1000 });
        const persist = sinon.stub(consensus, 'persistCapabilitySnapshot').resolves(1);
        let error = null;
        await consensus.storeSnapshot(103, [{ coinPair: 'BTC/USD', price: '1.00000000' }],
            1, 'proof', 100, 1).catch(err => { error = err; });
        expect(error && error.message).to.equal('oracle snapshot round 103 exceeds local maximum 102');
        expect(persist.called).to.equal(false);
        expect(consensus.implausibleSnapshotRounds).to.equal(1);
    });

    it('does not announce a solo round when the storage backstop refuses it', async function () {
        sinon.stub(Date, 'now').returns(100000);
        const submissions = new Map([['peer', {
            sender: 'peer',
            prices: [{ coinPair: 'BTC/USD', price: '1.00000000' }]
        }]]);
        const consensus = buildConsensus({
            epochStart: 0,
            roundInterval: 1000,
            getSubmissions: () => submissions
        });
        consensus.minSubmissions = 1;
        const finalized = sinon.spy();
        consensus.on('round:finalized', finalized);
        let error = null;
        await consensus.finalizeRound(103, 100, 1).catch(err => { error = err; });
        expect(error && error.message).to.equal('oracle snapshot round 103 exceeds local maximum 102');
        expect(finalized.called).to.equal(false);
        expect(consensus.finalized.has(103)).to.equal(false);
    });
});
