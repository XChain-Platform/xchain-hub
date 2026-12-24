'use strict';

const { expect } = require('chai');
const sinon = require('sinon');
const { STABLE_DUE, armGate } = require('../../../../helpers/armed_gates.js');
const ladder = require('../../../../../src/anchor/publisher/ladder/bundle_content_age.js');
const publish = require('../../../../../src/anchor/publisher/publish_bundle.js');

function subject(network){
    return Object.assign({
        identity: { getPubkeyHex: () => 'aa' },
        electionToleranceBlocks: 36,
        mayPublish: () => true,
        isRankZero: () => true,
        _skippedLeaderOnWake: 0,
    }, ladder, publish, { network });
}

describe('stable ANCHOR bundle due point', function(){
    afterEach(() => sinon.restore());

    it('keeps rank zero on the wake until the fixed daily due block', function(){
        armGate(sinon, STABLE_DUE);
        const pub = subject('regtest');
        const group = [{ chain: 'BTC', network: 'regtest', snapshot_block: 130 }];
        const due = pub.bundleLeaderDueBlock('regtest', 130, 100);
        expect(due).to.equal(244);

        const skipped = { rows: 0 };
        expect(pub.standsDownFromBundle(['aa'], group, -1, true, skipped)).to.equal(true);
        expect(pub.standsDownFromBundle(['aa'], group, 0, true, skipped)).to.equal(false);
    });

    it('leaves regtest on the legacy ladder until the gate is armed', function(){
        expect(subject('regtest').bundleLeaderDueBlock('regtest', 130, 100)).to.equal(100);
    });

    it('reads no checkpoint age when the BTC tip is unknown', async function(){
        const pub = Object.assign(subject('regtest'), {
            hub: {}, bundleElectionKey: () => 'k', rankUnlocked: (order, sender, since) => since,
            bundleContentBlock: async () => { throw new Error('age read without a tip'); },
        });
        const since = await pub.bundleSenderUnlocked('regtest', 130, ['aa'], 'aa',
            [{ chain: 'BTC', network: 'regtest', snapshot_block: 130 }]);
        expect(since).to.equal(null);
    });

    it('preserves the legacy content-age ladder while the gate is unarmed', function(){
        const pub = subject('mainnet');
        expect(pub.bundleLeaderDueBlock('mainnet', 130, 100)).to.equal(100);
        expect(pub.bundleLadderBlock([{ network: 'mainnet', snapshot_block: 130 }], 136, 100))
            .to.equal(166);
    });
});
