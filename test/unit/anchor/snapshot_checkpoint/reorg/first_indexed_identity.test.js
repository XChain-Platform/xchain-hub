'use strict';

// Copyright © 2025-2026 Dankest, LLC
// Based on XChain Platform by Dankest, LLC - https://dankest.llc
//
// SPDX-License-Identifier: AGPL-3.0-or-later

// Checkpoint reconciliation on a BTC indexer that does not hold block 1. Every public BTC
// chain's indexer begins at its network's consensus first block, so the chain identity the
// repair checks before it touches a stored checkpoint is that block's hash, read directly.

const { expect } = require('chai');
const sinon = require('sinon');
const { hash, block, checkpoint, harness } = require('../support/engine_harness.js');
const { readIndexerChainId, learnBtcChainId } = require(
    '../../../../../src/anchor/snapshot_checkpoint/chain_identity.js');

// The bundled consensus first blocks (src/coins/BTC.js): testnet re-genesised at 149700,
// mainnet starts at 950000. The 164312 pair is the live testnet incident: a checkpoint
// signed on the reorged-out block, beside the block the chain kept.
const TESTNET_FIRST = 149700;
const MAINNET_FIRST = 950000;
const FIRST_HASH = hash('7');
const REORGED_164312 = {
    block_hash: '000000001b6815ba4cf5eaaafdd1915a248f0ea56620c4611775b9fd0c18eb7e',
    state_root: 'e4585acc08bfa04acf818986208c93db231d7fe8e4cf4381f879ba710b6b2e60',
    state_root_version: 2,
};
const CANONICAL_164312 = {
    block_hash: '000000009e65f24151fcd24de352424a1dd0f417851cc879ea042ddb00b8fe2a',
    state_root: 'ebc31acb3592a934800482549040a2cce8ec3e161a1bfdb03c09a93e99fa4972',
    state_root_version: 2,
};

// An indexer holding first..tip less any gap [low, high]; every other height answers the
// indexer's own not-indexed error. first defaults to the testnet consensus first block.
function midChainIndexer(tip, options = {}) {
    const first = options.first === undefined ? TESTNET_FIRST : options.first;
    const gap = options.gap || [];
    return async height => {
        if (options.fault === height) throw new Error('transient indexer fault');
        if (height < first || height > tip || (height >= gap[0] && height <= gap[1]))
            return { error: 'block not indexed: ' + height };
        if (height === first) return block(height, { block_hash: FIRST_HASH });
        if (height === 164312) return block(height, CANONICAL_164312);
        return block(height);
    };
}

function requestedHeights(h) {
    return h.source.indexerCall.args.map(args => args[2].block_index);
}

function registerIdentityTest01() {
    it('repairs a reorged checkpoint on an indexer that does not hold block 1', async function () {
            const clock = sinon.useFakeTimers({ now: 100000 });
            const reorged = checkpoint('testnet', 164312, Object.assign({
                validator_signatures: '[{"pubkey":"old"}]',
            }, REORGED_164312));
            const h = harness({
                network: 'testnet',
                chainId: FIRST_HASH,
                stored: [reorged],
                due: [164318],
                tip: 170000,
                indexerCall: midChainIndexer(170000),
            });

            await h.engine.start();
            expect(h.invalidatedRows).to.have.length(0);
            clock.setSystemTime(Date.now() + h.engine.pollMs);
            await h.engine.tick();
            await h.engine.stop();

            expect(h.invalidatedRows).to.have.length(1);
            expect(h.invalidatedRows[0]).to.include(REORGED_164312);
            expect(h.rows.get('BTC|testnet|164312')).to.include(CANONICAL_164312);
            expect(h.identity.sign.calledOnce).to.equal(true);
            expect(h.db.setChainId.called).to.equal(false);
        });
}

function registerIdentityTest02() {
    it('keeps block 1 as the identity of an indexer that starts at genesis', async function () {
            const h = harness({
                network: 'testnet',
                stored: [checkpoint('testnet', 100)],
                due: [],
                tip: 106,
            });

            await h.engine.reconcileStoredCheckpoints();

            expect(requestedHeights(h)).to.deep.equal([1, 100]);
            expect(await readIndexerChainId(h.engine)).to.equal(hash('1'));
            expect(h.db.setChainId.called).to.equal(false);
        });
}

function registerIdentityTest03() {
    it('reads the consensus first block directly on testnet and mainnet', async function () {
            const testnet = harness({ network: 'testnet', indexerCall: midChainIndexer(164318) });
            const mainnet = harness({
                network: 'mainnet',
                indexerCall: midChainIndexer(979000, { first: MAINNET_FIRST }),
            });

            expect(await readIndexerChainId(testnet.engine)).to.equal(FIRST_HASH);
            expect(await readIndexerChainId(mainnet.engine)).to.equal(FIRST_HASH);

            expect(requestedHeights(testnet)).to.deep.equal([1, TESTNET_FIRST - 1, TESTNET_FIRST]);
            expect(requestedHeights(mainnet)).to.deep.equal([1, MAINNET_FIRST - 1, MAINNET_FIRST]);
        });
}

function registerIdentityTest04() {
    it('defers a pass whose first-block read faults after a fixed number of reads', async function () {
            const h = harness({
                network: 'testnet',
                chainId: FIRST_HASH,
                stored: [checkpoint('testnet', 164312, REORGED_164312)],
                due: [],
                tip: 164318,
                indexerCall: midChainIndexer(164318, { fault: TESTNET_FIRST }),
            });

            await h.engine.reconcileStoredCheckpoints();

            const once = [1, TESTNET_FIRST - 1, TESTNET_FIRST];
            expect(requestedHeights(h)).to.deep.equal(once.concat(once));
            expect(h.db.listActiveSnapshotCheckpoints.called).to.equal(false);
            expect(h.db.setChainId.called).to.equal(false);
        });
}

function registerIdentityTest05() {
    it('refuses a first block that disagrees with the stored chain id', async function () {
            const h = harness({
                network: 'testnet',
                chainId: hash('2'),
                stored: [checkpoint('testnet', 164312, REORGED_164312)],
                due: [],
                tip: 164318,
                indexerCall: midChainIndexer(164318),
            });

            await h.engine.reconcileStoredCheckpoints();

            expect(h.db.listActiveSnapshotCheckpoints.called).to.equal(false);
            expect(h.db.invalidateSnapshotCheckpoint.called).to.equal(false);
        });
}

// A hub with no stored id learns from an indexer that cannot vouch for the consensus first
// block: it must store nothing, so a later read cannot be judged against a wrong id.
async function expectNoIdentityLearned(indexerCall) {
    const h = harness({ network: 'testnet', indexerCall });
    h.db.getChainId = sinon.spy(async () => null);

    expect(await readIndexerChainId(h.engine)).to.equal(null);
    expect(await learnBtcChainId(h.engine)).to.equal(null);
    expect(h.db.setChainId.called).to.equal(false);
    return h;
}

function registerIdentityTest06() {
    it('learns no identity from an indexer whose blocks start after a gap at the first block', async function () {
            const h = await expectNoIdentityLearned(
                midChainIndexer(170000, { gap: [TESTNET_FIRST, 160000] }));

            expect(requestedHeights(h).slice(0, 3)).to.deep.equal([1, TESTNET_FIRST - 1, TESTNET_FIRST]);
        });
}

function registerIdentityTest07() {
    it('takes the consensus block, not the gap edge, from an indexer gapped above it', async function () {
            const h = harness({
                network: 'testnet',
                chainId: FIRST_HASH,
                indexerCall: midChainIndexer(170000, { gap: [TESTNET_FIRST + 1, 160000] }),
            });

            expect(await learnBtcChainId(h.engine)).to.equal(FIRST_HASH);

            expect(requestedHeights(h)).to.deep.equal([1, TESTNET_FIRST - 1, TESTNET_FIRST]);
            expect(h.db.setChainId.called).to.equal(false);
        });
}

function registerIdentityTest08() {
    it('learns no identity from an indexer that starts below the consensus first block', async function () {
            await expectNoIdentityLearned(midChainIndexer(170000, { first: TESTNET_FIRST - 200 }));
        });
}

function registerIdentityTest09() {
    it('learns no identity from an empty indexer', async function () {
            const h = await expectNoIdentityLearned(async height =>
                ({ error: 'block not indexed: ' + height }));

            const once = [1, TESTNET_FIRST - 1, TESTNET_FIRST];
            expect(requestedHeights(h)).to.deep.equal(once.concat(once));
        });
}

describe('SnapshotCheckpointEngine first indexed chain identity', function () {
    afterEach(function () { sinon.restore(); });
    registerIdentityTest01();
    registerIdentityTest02();
    registerIdentityTest03();
    registerIdentityTest04();
    registerIdentityTest05();
    registerIdentityTest06();
    registerIdentityTest07();
    registerIdentityTest08();
    registerIdentityTest09();
});
