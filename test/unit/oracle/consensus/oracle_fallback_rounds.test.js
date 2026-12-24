'use strict';

const sinon = require('sinon');
const { expect } = require('chai');
const OracleConsensus = require('../../../../src/oracle/consensus');
const { createMockHub } = require('../../../helpers/mockHub');

function pending(fallback) {
    return {
        round: 41,
        prices: [{ coinPair: 'BTC/USD', price: '1.00000000' }],
        btcBlockHeight: 900000,
        btcBlockTime: 1700000000,
        admitBlocks: null,
        prepares: new Set(['signer']),
        commits: new Set(['signer']),
        signatures: new Map(),
        memberPubkeys: null,
        fallback,
        fallbackLeader: fallback ? 'silent-leader' : null
    };
}

describe('OracleConsensus finalized fallback round count', function () {
    afterEach(function () { sinon.restore(); });

    async function finalize(fallback) {
        const hub = createMockHub();
        const consensus = new OracleConsensus(hub, { getSubmissions: sinon.stub().returns(new Map()) });
        sinon.stub(consensus, 'storeSnapshot').resolves();
        consensus.pendingRounds.set(41, pending(fallback));
        await consensus.finalizeCommittedRound(41);
        return consensus;
    }

    it('counts a durably finalized fallback once and retains the covered leader', async function () {
        const consensus = await finalize(true);
        expect(consensus._fallbackRounds).to.equal(1);
        expect(consensus._lastFallbackRound).to.equal(41);
        expect(consensus._lastFallbackLeader).to.equal('silent-leader');
        await consensus.finalizeCommittedRound(41);
        expect(consensus._fallbackRounds).to.equal(1);
    });

    it('does not count a normal leader finalization', async function () {
        const consensus = await finalize(false);
        expect(consensus._fallbackRounds).to.equal(0);
        expect(consensus._lastFallbackRound).to.equal(null);
        expect(consensus._lastFallbackLeader).to.equal(null);
    });
});
