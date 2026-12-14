'use strict';

// Copyright © 2025-2026 Dankest, LLC
// Based on XChain Platform by Dankest, LLC - https://dankest.llc
//
// SPDX-License-Identifier: AGPL-3.0-or-later

const { expect } = require('chai');
const sinon = require('sinon');
const checkpointDue = require('../../../../../src/anchor/snapshot_checkpoint/checkpoint_due.js');
const snapshotStats = require('../../../../../src/anchor/snapshot_checkpoint/stats.js');
const { key, hash, block, harness } = require('../support/engine_harness.js');

// A hub whose key joined the oracle_publish rotation after the checkpoint gate holds a backlog
// of uncheckpointed snapshots from before it joined. It may lead none of them, and only a live
// round writes a checkpoint row, so a scan that always restarts at the gate reads the same ten
// snapshots forever and the hub never reaches the slots it does lead.

const MINE = key('1');
const PEER = key('2');
const JOIN = 300;

// Snapshot blocks every 6 blocks from `from` up to `to`.
function snapshots(from, to) {
    const out = [];
    for (let block = from; block <= to; block += 6) out.push(block);
    return out;
}

// A harness whose scan honours the floor and the limit the way the SQL does, and whose
// rotation holds this hub's key only from JOIN up.
function joinedLate(options = {}) {
    const due = options.due || snapshots(106, 400);
    const h = harness({ pubkey: MINE, due, tip: options.tip === undefined ? 5000 : options.tip });
    h.db.listUncheckpointedSnapshotBlocks = sinon.spy(async (network, from, burial, limit) => due
        .filter(snapshotBlock => snapshotBlock >= from)
        .filter(snapshotBlock => !h.rows.has(['BTC', network, snapshotBlock - burial].join('|')))
        .sort((left, right) => left - right)
        .slice(0, limit)
        .map(snapshotBlock => ({ snapshot_block: snapshotBlock })));
    h.source.resolveCapabilityValidators = sinon.spy(async (capability, snapshotBlock) =>
        options.resolve ? options.resolve(snapshotBlock)
            : snapshotBlock >= JOIN ? [{ pubkey: MINE }, { pubkey: PEER }] : [{ pubkey: PEER }]);
    sinon.stub(h.engine, 'leadRound').resolves();
    sinon.stub(h.engine, 'scheduleFallbackTick');
    return h;
}

// The scan steps past not_validator snapshots and reaches this hub's own slots.
function registerScanTests() {
    it('reaches and leads a slot in the rotation it joined after the gate', async function () {
        const h = joinedLate();

        await h.engine.tick();

        expect(h.engine.leadRound.calledOnce).to.equal(true);
        const ledSnapshot = h.engine.leadRound.firstCall.args[2];
        expect(ledSnapshot).to.be.at.least(JOIN);
        expect(h.engine.leadRound.firstCall.args[1].map(row => row.pubkey)).to.include(MINE);
        expect(snapshotStats.getStats(h.engine).leader_skips.not_validator)
            .to.be.at.least(1);
    });

    it('keeps the scan at the gate and the pick unchanged while this hub is in every rotation', async function () {
        const h = joinedLate({ resolve: () => [{ pubkey: MINE }, { pubkey: PEER }] });
        const gate = h.engine.gateHeight();

        await h.engine.tick();

        expect(h.db.listUncheckpointedSnapshotBlocks.callCount).to.equal(1);
        expect(h.db.listUncheckpointedSnapshotBlocks.firstCall.args[1]).to.equal(gate);
        // A full window of ten keeps the newest-first pick: 106 + 9 * 6.
        expect(h.engine.leadRound.calledOnce).to.equal(true);
        expect(h.engine.leadRound.firstCall.args[2]).to.equal(160);
    });

    it('passes a long backlog in bounded steps and picks it up on the next tick', async function () {
        const join = 106 + 6 * 10 * (checkpointDue.DUE_PASS_LIMIT + 5);
        const h = joinedLate({
            due: snapshots(106, join + 60),
            resolve: block => block >= join ? [{ pubkey: MINE }] : [{ pubkey: PEER }],
        });
        h.engine.pollTimer = setInterval(() => {}, 60000);
        h.engine.btcChainId = hash('1');

        expect(await h.engine.checkpointNextDue()).to.equal(false);
        expect(h.source.resolveCapabilityValidators.callCount)
            .to.equal(checkpointDue.DUE_PASS_LIMIT);
        expect(h.engine.dueScanFloor).to.be.above(106).and.below(join);
        expect(h.engine.scheduleFallbackTick.calledOnce).to.equal(true);
        expect(h.rows.size).to.equal(0);

        await h.engine.tick();
        clearInterval(h.engine.pollTimer);

        // Sole validator from the join height up: the hub stores its own checkpoints there.
        expect([...h.rows.values()].every(row => row.block_index + 6 >= join)).to.equal(true);
        expect(h.rows.size).to.be.above(0);
    });
}

// Any decision other than not_validator, or a scan that does not move, stops where it did.
function registerUnchangedTests() {
    it('does not pass a snapshot whose validator set could not be read', async function () {
        // The shape resolveCapabilityValidators returns when the indexer could not serve the set.
        const h = joinedLate({ resolve: () => Object.assign([], { snapshotUnavailable: true }) });

        await h.engine.tick();

        expect(h.db.listUncheckpointedSnapshotBlocks.callCount).to.equal(1);
        expect(h.engine.leadRound.called).to.equal(false);
        expect(snapshotStats.getStats(h.engine).leader_skips.empty_validator_set)
            .to.equal(1);
    });

    it('stops passing when the scan does not move past the floor', async function () {
        const h = harness({ pubkey: MINE, validators: [{ pubkey: PEER }], due: [106], tip: 5000 });
        sinon.stub(h.engine, 'scheduleFallbackTick');

        await h.engine.tick();

        expect(h.db.listUncheckpointedSnapshotBlocks.callCount).to.be.at.most(2);
        expect(h.engine.tickRequested).to.equal(false);
        expect(h.engine.scheduleFallbackTick.called).to.equal(false);
        expect(snapshotStats.getStats(h.engine).due_snapshot_block).to.equal(106);
    });
}

// The floor the scan starts from comes back down when reconcile invalidates a checkpoint.
function registerFloorTests() {
    it('rescans from a checkpoint that reorg reconcile invalidated below the floor', function () {
        const h = joinedLate();
        h.engine.dueScanFloor = 400;

        checkpointDue.lowerDueScanFloor(h.engine, 250);
        expect(h.engine.dueScanFloor).to.equal(250);
        expect(checkpointDue.dueScanFloor(h.engine)).to.equal(250);

        checkpointDue.lowerDueScanFloor(h.engine, 390);
        expect(h.engine.dueScanFloor).to.equal(250);
    });

    it('lowers the floor when reconcile invalidates a stored checkpoint', async function () {
        const clock = sinon.useFakeTimers({ now: 100000 });
        const h = harness({ pubkey: MINE, tip: 106 });
        await h.engine.tick();
        h.setBlock(block(100, { block_hash: hash('c'), state_root: hash('d') }));
        await h.engine.tick();
        h.engine.dueScanFloor = 9000;
        h.engine.dueScanFloorChainId = h.engine.btcChainId;
        clock.setSystemTime(Date.now() + h.engine.pollMs);

        await h.engine.tick();

        expect(h.invalidatedRows.map(row => row.block_index)).to.deep.equal([100]);
        expect(h.engine.dueScanFloor).to.equal(100);
        expect(h.db.listUncheckpointedSnapshotBlocks.lastCall.args[1]).to.equal(100);
    });
}

// A floor passed on one BTC chain does not survive a regtest re-genesis under a new id.
function registerChainTests() {
    it('rescans from the gate when the BTC chain id changes under a passed floor', async function () {
        const h = joinedLate();
        h.engine.btcChainId = hash('1');
        h.engine.dueScanFloor = 401;
        h.engine.dueScanFloorChainId = hash('1');
        expect(checkpointDue.dueScanFloor(h.engine)).to.equal(401);

        h.engine.btcChainId = hash('e');
        expect(checkpointDue.dueScanFloor(h.engine)).to.equal(h.engine.gateHeight());
    });

    it('tags a pass with the chain id its rows were read under, not one learned mid-scan', async function () {
        const h = joinedLate({ resolve: () => [{ pubkey: PEER }] });
        const gate = h.engine.gateHeight();
        h.engine.btcChainId = hash('1');
        h.source.resolveCapabilityValidators = sinon.spy(async () => {
            h.engine.btcChainId = hash('e');
            return [{ pubkey: PEER }];
        });

        expect(await h.engine.checkpointNextDue()).to.equal(false);

        expect(h.db.listUncheckpointedSnapshotBlocks.firstCall.args[1]).to.equal(gate);
        expect(h.db.listUncheckpointedSnapshotBlocks.secondCall.args[1]).to.equal(gate);
    });
}

describe('snapshot due scan past snapshots this hub is not a validator for', function () {
    afterEach(function () {
        sinon.restore();
    });

    registerScanTests();
    registerUnchangedTests();
    registerFloorTests();
    registerChainTests();
});
