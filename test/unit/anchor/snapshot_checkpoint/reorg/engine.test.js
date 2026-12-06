'use strict';

// Copyright © 2025-2026 Dankest, LLC
// Based on XChain Platform by Dankest, LLC - https://dankest.llc
//
// SPDX-License-Identifier: AGPL-3.0-or-later

const { expect } = require('chai');
const sinon = require('sinon');
const { hash, block, checkpoint, harness } = require('../support/engine_harness.js');

function registerReorgTest01() {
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
}

function registerReorgTest02() {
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
}

function registerReorgTest03() {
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
}

function registerReorgTest04() {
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
}

function registerReorgTest05() {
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
}

function registerReorgTest06() {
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
}

function registerReorgTest07() {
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
}

function registerReorgTest08() {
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
}

function registerReorgTest09() {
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
}

function registerReorgTest10() {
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
}

function registerReorgTest11() {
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
}

function registerReorgTest12() {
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
}

function registerReorgTest13() {
    it('continues due checkpoint work when tick reconciliation throws', async function () {
            const h = harness({ due: [] });
            sinon.stub(h.engine, 'reconcileStoredCheckpoints')
                .rejects(new Error('reconcile query unavailable'));
            sinon.stub(h.engine, 'checkpointNextDue').resolves(false);

            await h.engine.tick();

            expect(h.engine.checkpointNextDue.calledOnce).to.equal(true);
            expect(h.engine.getStats().tick_failures).to.equal(0);
        });
}

function registerReorgTest14() {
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
}

function registerReorgTest15() {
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
}

function registerReorgTest16() {
    it('continues startup when the reconcile query is unavailable', async function () {
            const h = harness({ due: [] });
            h.db.listActiveSnapshotCheckpoints = sinon.stub().rejects(new Error('migration pending'));

            await h.engine.start();
            expect(h.engine.pollTimer).to.not.equal(null);
            await h.engine.stop();
        });
}

describe('SnapshotCheckpointEngine', function () {
    afterEach(function () { sinon.restore(); });
    registerReorgTest01();
    registerReorgTest02();
    registerReorgTest03();
    registerReorgTest04();
    registerReorgTest05();
    registerReorgTest06();
    registerReorgTest07();
    registerReorgTest08();
    registerReorgTest09();
    registerReorgTest10();
    registerReorgTest11();
    registerReorgTest12();
    registerReorgTest13();
    registerReorgTest14();
    registerReorgTest15();
    registerReorgTest16();
});
