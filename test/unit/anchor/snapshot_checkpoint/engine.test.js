'use strict';

// Copyright © 2025-2026 Dankest, LLC
// Based on XChain Platform by Dankest, LLC - https://dankest.llc
//
// SPDX-License-Identifier: AGPL-3.0-or-later

const { expect } = require('chai');
const sinon = require('sinon');
const gateRegistry = require('../../../../src/consensus/gate_registry.js');
const SnapshotCheckpointEngine = require(
    '../../../../src/anchor/snapshot_checkpoint/engine.js');
const { key, hash, block, checkpoint, harness } = require('./support/engine_harness.js');

const GATE = SnapshotCheckpointEngine.SNAPSHOT_CHECKPOINT_ACTIVATION;
const ARMING_SENTINEL = 'anchor_bundle_order_activation.ANCHOR_BUNDLE_ORDER_ACTIVATION';

function stubUnarmedGate(network) {
    const realGet = gateRegistry.get;
    const realActiveAt = gateRegistry.activeAt;
    sinon.stub(gateRegistry, 'get').callsFake(gateKey => {
        if(gateKey !== GATE) return realGet(gateKey);
        return Object.assign({}, realGet(gateKey), {
            [network]: gateRegistry.UNARMED,
            ['BTC:' + network]: gateRegistry.UNARMED,
        });
    });
    sinon.stub(gateRegistry, 'activeAt').callsFake((gateKey, activeNetwork, coin, height, time) =>
        gateKey === GATE && activeNetwork === network ? false :
            realActiveAt(gateKey, activeNetwork, coin, height, time));
}

function registerGateTests() {
    it('reads a BTC-height hub gate armed on mainnet, regtest, and testnet at its v0.25.0 heights', function () {
        const row = gateRegistry.get(GATE);
        const mainnet = gateRegistry.get(ARMING_SENTINEL).mainnet;
        // The v0.25.0 cut arms BTC:testnet at 157073.
        expect(row).to.deep.equal({
            mainnet,
            'BTC:testnet': 157073,
            'LTC:testnet': 4928460,
            'DOGE:testnet': 68009330,
            testnet: gateRegistry.UNARMED,
            regtest: 0,
        });
        expect(gateRegistry.activeAt(GATE, 'regtest', 'BTC', 0, 0)).to.equal(true);
        expect(gateRegistry.activeAt(GATE, 'testnet', 'BTC', 157072, 0)).to.equal(false);
        expect(gateRegistry.activeAt(GATE, 'testnet', 'BTC', 157073, 0)).to.equal(true);
        const mainnetArmed = Number.isSafeInteger(row.mainnet) && row.mainnet < gateRegistry.UNARMED;
        const mainnetBlock = mainnetArmed ? row.mainnet : 1000000;
        expect(gateRegistry.activeAt(GATE, 'mainnet', 'BTC', mainnetBlock, 0))
            .to.equal(mainnetArmed);
    });

    for (const network of ['testnet', 'mainnet']) {
        it('produces nothing while the gate is unarmed on ' + network, async function () {
            stubUnarmedGate(network);
            const h = harness({ network });
            await h.engine.tick();
            expect(h.db.insertSnapshotCheckpoint.called).to.equal(false);
            expect(h.source.indexerCall.args.every(args => args[2].block_index === 1))
                .to.equal(true);
            expect(h.identity.sign.called).to.equal(false);
        });
    }
}

// The v0.25.0 testnet arming names the BTC-anchored height under 'BTC:testnet' and keeps
// the bare testnet entry UNARMED. The scan floor must read the coin-scoped entry the way
// activeAt does, or no testnet snapshot is ever checkpointed and every TLTC and TDOGE
// mirror row waits on a proof that never comes.
function registerCoinScopedGateTests() {
    afterEach(function () { sinon.restore(); });

    function stubCoinScopedGate(table) {
        const realGet = gateRegistry.get;
        const realActiveAt = gateRegistry.activeAt;
        sinon.stub(gateRegistry, 'get').callsFake(gateKey =>
            gateKey === GATE ? table : realGet(gateKey));
        sinon.stub(gateRegistry, 'activeAt').callsFake((gateKey, network, coin, height, time) => {
            if (gateKey !== GATE) return realActiveAt(gateKey, network, coin, height, time);
            const scoped = coin + ':' + network;
            const threshold = Object.prototype.hasOwnProperty.call(table, scoped) ? table[scoped] : table[network];
            return Number.isSafeInteger(threshold) && height >= threshold;
        });
    }

    it('scans from the BTC:<network> height when only the coin-scoped entry is armed', async function () {
        stubCoinScopedGate({
            mainnet: gateRegistry.UNARMED,
            'BTC:testnet': 157073,
            'LTC:testnet': 4928460,
            'DOGE:testnet': 68009330,
            testnet: gateRegistry.UNARMED,
            regtest: 0,
        });
        const h = harness({ network: 'testnet', due: [157080], tip: 157120 });

        expect(h.engine.gateHeight()).to.equal(157073);
        await h.engine.tick();

        expect(h.db.listUncheckpointedSnapshotBlocks.firstCall.args)
            .to.deep.equal(['testnet', 157073, 6, 10]);
        expect([...h.rows.values()].map(row => row.block_index)).to.deep.equal([157074]);
    });

    it('falls back to the bare network entry and stays unarmed when neither is armed', function () {
        stubCoinScopedGate({ mainnet: gateRegistry.UNARMED, testnet: 42, regtest: 0 });
        expect(harness({ network: 'testnet' }).engine.gateHeight()).to.equal(42);
        expect(harness({ network: 'mainnet' }).engine.gateHeight()).to.equal(gateRegistry.UNARMED);
    });
}

function registerSoleValidatorTests() {
    it('persists one sole-validator row per distinct snapshot block, oldest first', async function () {
        const h = harness({ due: [118, 106, 112, 106] });

        await h.engine.tick();
        await h.engine.tick();
        await h.engine.tick();

        expect([...h.rows.values()].map(row => row.block_index)).to.deep.equal([100, 106, 112]);
        expect(h.db.listUncheckpointedSnapshotBlocks.firstCall.args)
            .to.deep.equal(['regtest', 0, 6, 10]);
        for (const row of h.rows.values()) {
            expect(row).to.include({
                chain: 'BTC',
                network: 'regtest',
                block_hash: hash('a'),
                state_root: hash('b'),
                state_root_version: 1,
            });
            expect(JSON.parse(row.validator_signatures)).to.deep.equal([{
                pubkey: key('1'),
                sig: 'f'.repeat(128),
            }]);
        }
    });

    it('waits until the BTC tip reaches the checkpoint plus confirmations', async function () {
        const h = harness({ tip: 105 });
        await h.engine.tick();
        expect(h.source.indexerCall.args.every(args => args[2].block_index === 1))
            .to.equal(true);
        expect(h.db.insertSnapshotCheckpoint.called).to.equal(false);

        h.setTip(106);
        await h.engine.tick();
        expect(h.db.insertSnapshotCheckpoint.calledOnce).to.equal(true);
    });
}

function registerLeaderTests() {
    it('rotates the leader over sorted distinct validator pubkeys', async function () {
        const validators = [
            { pubkey: key('2') },
            { pubkey: key('1') },
            { pubkey: key('2') },
        ];
        const leading = harness({ validators, due: [106], block: block(100) });
        sinon.stub(leading.engine, 'leadRound').resolves();
        await leading.engine.tick();
        expect(leading.engine.leadRound.calledOnce).to.equal(true);
        expect(leading.engine.leadRound.firstCall.args[1].map(row => row.pubkey))
            .to.deep.equal([key('1'), key('2')]);

        // The tip sits exactly at the due height, inside the turn hub's fallback wait.
        const following = harness({ validators, due: [107], block: block(101), tip: 107 });
        sinon.stub(following.engine, 'leadRound').resolves();
        await following.engine.tick();
        expect(following.engine.leadRound.called).to.equal(false);
        expect(following.identity.sign.called).to.equal(false);
    });

    it('hands a multi-member payload to leadRound without writing either checkpoint family', async function () {
        const h = harness({ validators: [{ pubkey: key('1') }, { pubkey: key('2') }] });
        sinon.stub(h.engine, 'leadRound').resolves();
        await h.engine.tick();

        expect(h.engine.leadRound.calledOnce).to.equal(true);
        expect(h.engine.leadRound.firstCall.args[0]).to.deep.equal({
            chain: 'BTC',
            network: 'regtest',
            block_index: 100,
            block_hash: hash('a'),
            state_root: hash('b'),
            state_root_version: 1,
        });
        expect(h.db.insertSnapshotCheckpoint.called).to.equal(false);
        expect(h.db.insertStateCheckpoint.called).to.equal(false);
        expect(h.peerManager.broadcast.called).to.equal(false);
    });
}

function registerRefusalTests() {
    it('refuses rootless blocks before signing', async function () {
        const h = harness({ block: block(100, { state_root: null }) });
        await h.engine.tick();
        expect(h.identity.sign.called).to.equal(false);
        expect(h.db.insertSnapshotCheckpoint.called).to.equal(false);
    });

    it('keeps the first signed payload and refuses another payload for the same B', async function () {
        const h = harness({ validators: [{ pubkey: key('1') }, { pubkey: key('2') }] });
        sinon.stub(h.engine, 'leadRound').resolves();
        await h.engine.tick();
        h.setBlock(block(100, { block_hash: hash('c') }));
        await h.engine.tick();

        expect(h.identity.sign.calledOnce).to.equal(true);
        expect(h.engine.leadRound.calledOnce).to.equal(true);
        expect(h.db.insertSnapshotCheckpoint.called).to.equal(false);
    });

    it('refuses a payload that conflicts with the row already stored at B', async function () {
        const stored = checkpoint('regtest', 100, { block_hash: hash('c') });
        const h = harness({ stored: [stored], tip: 106 });
        h.db.listUncheckpointedSnapshotBlocks = sinon.spy(async () => [
            { snapshot_block: 106 },
        ]);

        expect(await h.engine.checkpointNextDue()).to.equal(false);

        expect(h.identity.sign.called).to.equal(false);
        expect(h.db.invalidateSnapshotCheckpoint.called).to.equal(false);
        expect(h.rows.get('BTC|regtest|100')).to.equal(stored);
    });
}

function registerReorgTests() {
    it('invalidates a reorged checkpoint, hides it, and signs its canonical replacement', async function () {
        const clock = sinon.useFakeTimers({ now: 100000 });
        const h = harness({ tip: 106 });
        await h.engine.tick();
        h.setBlock(block(100, { block_hash: hash('c'), state_root: hash('d') }));

        await h.engine.tick();
        expect(h.invalidatedRows).to.have.length(0);
        clock.setSystemTime(Date.now() + h.engine.pollMs);
        await h.engine.tick();

        expect(h.invalidatedRows).to.have.length(1);
        expect(h.invalidatedRows[0]).to.include({
            block_index: 100,
            block_hash: hash('a'),
            state_root: hash('b'),
        });
        expect(await h.db.getSnapshotCheckpoint('BTC', 'regtest', 100)).to.include({
            block_hash: hash('c'),
            state_root: hash('d'),
        });
        expect(h.identity.sign.callCount).to.equal(2);
    });

    it('leaves an unchanged checkpoint untouched', async function () {
        const h = harness({ tip: 106 });
        await h.engine.tick();
        const stored = Object.assign({}, h.rows.get('BTC|regtest|100'));

        await h.engine.tick();

        expect(h.db.invalidateSnapshotCheckpoint.called).to.equal(false);
        expect(h.invalidatedRows).to.deep.equal([]);
        expect(h.rows.get('BTC|regtest|100')).to.deep.equal(stored);
        expect(h.identity.sign.calledOnce).to.equal(true);
    });

    it('repairs and re-signs a stale checkpoint below the tick window after restart', async function () {
        const clock = sinon.useFakeTimers({ now: 100000 });
        const stale = checkpoint('regtest', 100, {
            block_hash: hash('a'),
            state_root: hash('b'),
            validator_signatures: '[{"pubkey":"old"}]',
        });
        const h = harness({
            stored: [stale],
            block: block(100, { block_hash: hash('c'), state_root: hash('d') }),
            tip: 1000,
        });

        await h.engine.start();
        expect(h.invalidatedRows).to.have.length(0);
        clock.setSystemTime(Date.now() + h.engine.pollMs);
        await h.engine.tick();
        await h.engine.stop();

        expect(h.invalidatedRows).to.have.length(1);
        expect(h.rows.get('BTC|regtest|100')).to.include({
            block_hash: hash('c'),
            state_root: hash('d'),
        });
        expect(h.identity.sign.calledOnce).to.equal(true);
    });

    it('contains a thrown indexer error to its row and continues the scan', async function () {
        const stored = [100, 101, 102].map(height => checkpoint('regtest', height));
        const h = harness({
            stored,
            due: [],
            tip: 102,
            indexerCall: async height => {
                if (height === 1) return block(1, { block_hash: hash('1') });
                if (height === 101) throw new Error('transient indexer fault');
                return block(height);
            },
        });

        await h.engine.reconcileStoredCheckpoints();

        expect(h.source.indexerCall.args.map(args => args[2].block_index))
            .to.deep.equal([1, 102, 101, 100]);
        expect(h.invalidatedRows).to.deep.equal([]);
    });

    it('stops after consecutive unavailable rows from a lagging indexer', async function () {
        const stored = [100, 101, 102, 103].map(height => checkpoint('regtest', height));
        const h = harness({
            stored,
            due: [],
            tip: 104,
            indexerCall: async height => {
                if (height === 1) return block(1, { block_hash: hash('1') });
                return height > 100 ? null : block(height);
            },
        });

        await h.engine.reconcileStoredCheckpoints();

        expect(h.source.indexerCall.args.map(args => args[2].block_index))
            .to.deep.equal([1, 103, 102, 101]);
        expect(h.invalidatedRows).to.deep.equal([]);
    });

    it('invalidates several stale rows only after a confirming pass', async function () {
        const clock = sinon.useFakeTimers({ now: 100000 });
        const stored = [100, 101].map(height => checkpoint('regtest', height));
        const h = harness({
            stored,
            due: [],
            tip: 106,
            indexerCall: async height => height === 1
                ? block(1, { block_hash: hash('1') })
                : block(height, { block_hash: hash('c'), state_root: hash('d') }),
        });

        await h.engine.reconcileStoredCheckpoints();
        expect(h.invalidatedRows).to.have.length(0);
        clock.setSystemTime(Date.now() + h.engine.pollMs);
        await h.engine.reconcileStoredCheckpoints();

        expect(h.invalidatedRows.map(row => row.block_index)).to.deep.equal([101, 100]);
    });

    it('caps mass invalidation at three rows in one pass', async function () {
        const clock = sinon.useFakeTimers({ now: 100000 });
        const stored = [100, 101, 102, 103, 104]
            .map(height => checkpoint('regtest', height));
        const h = harness({
            stored,
            due: [],
            tip: 106,
            indexerCall: async height => height === 1
                ? block(1, { block_hash: hash('1') })
                : block(height, { block_hash: hash('c'), state_root: hash('d') }),
        });

        await h.engine.reconcileStoredCheckpoints();
        clock.setSystemTime(Date.now() + h.engine.pollMs);
        await h.engine.reconcileStoredCheckpoints();

        expect(h.invalidatedRows.map(row => row.block_index)).to.deep.equal([104, 103, 102]);
        expect([...h.rows.values()].map(row => row.block_index).sort()).to.deep.equal([100, 101]);
    });

    it('bounds poll reconciliation to the newest sixteen BTC heights', async function () {
        const inWindow = Array.from({ length: 16 }, (_, index) =>
            checkpoint('regtest', 985 + index));
        const h = harness({
            stored: [checkpoint('regtest', 984), ...inWindow],
            due: [],
            tip: 1000,
        });

        await h.engine.reconcileStoredCheckpoints();

        expect(h.db.listActiveSnapshotCheckpoints.firstCall.args).to.deep.equal([
            'BTC', 'regtest', { minBlockIndex: 985, maxBlockIndex: 1000, limit: 16 },
        ]);
        expect(h.source.indexerCall.args.map(args => args[2].block_index))
            .to.deep.equal([1, ...Array.from({ length: 16 }, (_, index) => 1000 - index)]);
    });

    it('keeps a signed fence after one transient bad canonical read', async function () {
        const clock = sinon.useFakeTimers({ now: 100000 });
        const h = harness({ due: [], tip: 106 });
        expect(h.engine.signedRecord.claim(checkpoint('regtest', 100))).to.equal(true);
        h.setBlock(block(100, { block_hash: hash('c'), state_root: hash('d') }));

        await h.engine.reconcileCheckpointHeight(100);
        h.setBlock(block(100));
        clock.setSystemTime(Date.now() + h.engine.pollMs);
        await h.engine.reconcileCheckpointHeight(100);

        expect(h.engine.signedRecord.held('regtest', 100)).to.include({
            block_hash: hash('a'),
            state_root: hash('b'),
        });
    });

    it('requires two separated observations before clearing a stale signed fence', async function () {
        const clock = sinon.useFakeTimers({ now: 100000 });
        const h = harness({ due: [], tip: 106 });
        expect(h.engine.signedRecord.claim(checkpoint('regtest', 100))).to.equal(true);
        h.setBlock(block(100, { block_hash: hash('c'), state_root: hash('d') }));

        await h.engine.reconcileCheckpointHeight(100);
        expect(h.engine.signedRecord.held('regtest', 100)).to.include({
            block_hash: hash('a'),
            state_root: hash('b'),
        });
        clock.setSystemTime(Date.now() + h.engine.pollMs);
        await h.engine.reconcileCheckpointHeight(100);

        expect(h.engine.signedRecord.held('regtest', 100)).to.equal(null);
    });

    it('keeps independent mismatch ages across interleaved peer and tick checks', async function () {
        const clock = sinon.useFakeTimers({ now: 100000 });
        const stored = [100, 101].map(height => checkpoint('regtest', height));
        const h = harness({
            stored,
            due: [],
            tip: 106,
            indexerCall: async height => height === 1
                ? block(1, { block_hash: hash('1') })
                : block(height, { block_hash: hash('c'), state_root: hash('d') }),
        });

        await h.engine.reconcileStoredCheckpoints();
        await h.engine.reconcileCheckpointHeight(101);
        expect(h.invalidatedRows).to.deep.equal([]);
        clock.setSystemTime(Date.now() + h.engine.pollMs - 1);
        await h.engine.reconcileStoredCheckpoints();
        expect(h.invalidatedRows).to.deep.equal([]);
        clock.setSystemTime(Date.now() + 1);
        await h.engine.reconcileStoredCheckpoints();

        expect(h.invalidatedRows.map(row => row.block_index)).to.deep.equal([101, 100]);
    });

    it('rate-limits peer-triggered reconciliation independently per height', async function () {
        const stored = [100, 101].map(height => checkpoint('regtest', height));
        const h = harness({ stored, due: [], tip: 106 });

        await h.engine.reconcileCheckpointHeight(100);
        await h.engine.reconcileCheckpointHeight(100);
        await h.engine.reconcileCheckpointHeight(101);

        const checked = h.source.indexerCall.args.map(args => args[2].block_index);
        expect(checked.filter(height => height === 100)).to.have.length(1);
        expect(checked.filter(height => height === 101)).to.have.length(1);
    });

    it('continues due checkpoint work when tick reconciliation throws', async function () {
        const h = harness({ due: [] });
        sinon.stub(h.engine, 'reconcileStoredCheckpoints')
            .rejects(new Error('reconcile query unavailable'));
        sinon.stub(h.engine, 'checkpointNextDue').resolves(false);

        await h.engine.tick();

        expect(h.engine.checkpointNextDue.calledOnce).to.equal(true);
        expect(h.engine.getStats().tick_failures).to.equal(0);
    });

    it('does not trust checkpoint replies from another chain identity', async function () {
        const h = harness({
            network: 'testnet',
            stored: [checkpoint('testnet', 100)],
            due: [],
            tip: 106,
            indexerChainId: hash('2'),
        });

        await h.engine.reconcileStoredCheckpoints();

        expect(h.db.listActiveSnapshotCheckpoints.called).to.equal(false);
        expect(h.db.invalidateSnapshotCheckpoint.called).to.equal(false);
    });

    it('pages one full descending sweep during startup', async function () {
        const stored = Array.from({ length: 51 }, (_, index) =>
            checkpoint('regtest', index + 2));
        const h = harness({ stored, due: [], tip: 60 });

        await h.engine.start();
        await h.engine.stop();

        expect(h.db.listActiveSnapshotCheckpoints.callCount).to.equal(2);
        expect(h.db.listActiveSnapshotCheckpoints.firstCall.args[2])
            .to.deep.equal({ beforeBlockIndex: undefined, limit: 50 });
        expect(h.db.listActiveSnapshotCheckpoints.secondCall.args[2])
            .to.deep.equal({ beforeBlockIndex: 3, limit: 50 });
    });

    it('continues startup when the reconcile query is unavailable', async function () {
        const h = harness({ due: [] });
        h.db.listActiveSnapshotCheckpoints = sinon.stub().rejects(new Error('migration pending'));

        await h.engine.start();
        expect(h.engine.pollTimer).to.not.equal(null);
        await h.engine.stop();
    });
}

function registerStatsTests() {
    it('counts repeated co-sign refusals even when their log key is deduplicated', function () {
        const h = harness();
        expect(h.engine.noteSkip('sign_request_malformed', { sender: 'peer' })).to.equal(true);
        expect(h.engine.noteSkip('sign_request_malformed', { sender: 'peer' })).to.equal(false);
        const stats = h.engine.getStats();
        expect(stats.cosign_declines_total).to.equal(2);
        expect(stats.cosign_declines).to.deep.equal({ malformed: 2 });
    });

    it('reports a due snapshot before a non-leading decision', async function () {
        const h = harness({
            pubkey: key('9'),
            validators: [{ pubkey: key('1') }, { pubkey: key('2') }],
            due: [106],
            tip: 106
        });
        await h.engine.tick();
        expect(h.engine.getStats()).to.include({ due_snapshot_block: 106, due_overdue_blocks: 0 });
    });

    it('counts a failed tick and does not report it as successful', async function () {
        const h = harness();
        h.engine._startedAt = Date.now() - 1000;
        sinon.stub(h.engine, 'checkpointNextDue').rejects(new Error('probe failure'));
        let error;
        try { await h.engine.tick(); } catch (e) { error = e; }
        expect(error).to.have.property('message', 'probe failure');
        expect(h.engine.getStats().tick_failures).to.equal(1);
        expect(h.engine._lastTickOkAt).to.equal(null);
    });
}

describe('SnapshotCheckpointEngine', function () {
    registerGateTests();
    registerCoinScopedGateTests();
    registerSoleValidatorTests();
    registerLeaderTests();
    registerRefusalTests();
    registerReorgTests();
    registerStatsTests();
});
