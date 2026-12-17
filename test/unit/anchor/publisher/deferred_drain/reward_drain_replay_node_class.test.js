'use strict';

const { expect } = require('chai');
const path = require('path');
const registry = require('../../../../../src/consensus/gate_registry.js');
const {
    REPLAY_NODE_CLASS_GATE, replayNodeClassGateProven, judgeWithReplayNodeClass
} = require('../../../../../src/anchor/publisher/deferred_drain/replay_node_class.js');
const { siblingCheckout, skipOrFail } = require('../../../../helpers/sibling_checkout.js');

const INDEXER_REGISTRY = path.join(__dirname,
    '../../../../../../xchain-indexer/src/consensus/gate_registry.js');
const STALE = 'invalid: CHECKPOINT_SEQ (stale; replay of an older checkpoint)';

function tipAt(height, network = 'mainnet'){
    return async (coin, method) => {
        expect([coin, method]).to.deep.equal(['BTC', 'getblockhashes']);
        return { network, block_index: height };
    };
}

describe('reward drain: replay node-class gate', function () {
    it('holds the hub gate row equal to the indexer reward-derive row', function () {
        if(!skipOrFail(this, siblingCheckout(__dirname, INDEXER_REGISTRY),
            'the replay node-class row parity guard')) return;
        expect(registry.get(REPLAY_NODE_CLASS_GATE))
            .to.deep.equal(require(INDEXER_REGISTRY).get(REPLAY_NODE_CLASS_GATE));
    });

    it('proves activation only when the six-block margin reaches the gate', async function () {
        expect(await replayNodeClassGateProven(tipAt(981505), 'mainnet', new Set())).to.equal('unproven');
        expect(await replayNodeClassGateProven(tipAt(981506), 'mainnet', new Set())).to.equal('on');
    });

    it('resolves genesis and unarmed networks without a BTC read', async function () {
        const unread = async () => { throw new Error('unexpected BTC read'); };
        expect(await replayNodeClassGateProven(unread, 'regtest', new Set())).to.equal('on');
        expect(await replayNodeClassGateProven(unread, 'unknown', new Set())).to.equal('off');
    });

    it('holds a changed stale-replay verdict while the gate proof is immature', async function () {
        const publisher = { indexerCall: tipAt(981505) };
        const judge = async (rows, wanted) => rows && wanted.replayNodeClass === true ? 'verified' : 'rejected';
        const logger = { warn: () => {} };
        expect(await judgeWithReplayNodeClass(publisher, [{ status: STALE }],
            { network: 'mainnet' }, judge, logger)).to.equal('unknown');
    });

    it('passes the proven state into stale-replay binding and caches it', async function () {
        let calls = 0;
        const publisher = { indexerCall: async (...args) => { calls++; return tipAt(981506)(...args); } };
        const judge = async (judgedRows, wanted) => judgedRows && wanted.replayNodeClass === true ? 'verified' : 'rejected';
        const logger = { warn: () => {} };
        const rows = [{ status: STALE }];
        expect(await judgeWithReplayNodeClass(publisher, rows, { network: 'mainnet' }, judge, logger))
            .to.equal('verified');
        expect(await judgeWithReplayNodeClass(publisher, rows, { network: 'mainnet' }, judge, logger))
            .to.equal('verified');
        expect(calls).to.equal(1);
    });
});
