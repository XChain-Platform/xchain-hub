'use strict';

// Copyright (c) 2025-2026 Dankest, LLC
// Based on XChain Platform by Dankest, LLC - https://dankest.llc
//
// SPDX-License-Identifier: AGPL-3.0-or-later

// Snapshot sets written before any key staked for oracle_publish have an empty rotation, so no
// hub can ever lead them and they stay uncheckpointed forever. The due scan reads the oldest
// ten uncheckpointed sets, so more than ten of them must not hide every later set.

const { expect } = require('chai');
const sinon = require('sinon');
const checkpointDue = require('../../../../../src/anchor/snapshot_checkpoint/checkpoint_due.js');
const snapshotStats = require('../../../../../src/anchor/snapshot_checkpoint/stats.js');
const { key, harness } = require('../support/engine_harness.js');

const MINE = key('1');
const FIRST_STAKED = 106 + 6 * 120;

// Snapshot blocks every 6 blocks from `from` up to `to`.
function snapshots(from, to) {
    const out = [];
    for (let block = from; block <= to; block += 6) out.push(block);
    return out;
}

function unavailable() {
    return Object.assign([], { snapshotUnavailable: true });
}

// A harness whose scan honours the floor and the limit the way the SQL does, with an empty
// rotation below FIRST_STAKED and this hub as the sole validator from there up.
function prestake(options = {}) {
    const firstStaked = options.firstStaked || FIRST_STAKED;
    const due = snapshots(106, firstStaked + 30);
    const h = harness({ pubkey: MINE, due, tip: 5000 });
    h.db.listUncheckpointedSnapshotBlocks = sinon.spy(async (network, from, burial, limit) => due
        .filter(snapshotBlock => snapshotBlock >= from)
        .filter(snapshotBlock => !h.rows.has(['BTC', network, snapshotBlock - burial].join('|')))
        .sort((left, right) => left - right)
        .slice(0, Math.min(limit, 100))
        .map(snapshotBlock => ({ snapshot_block: snapshotBlock })));
    h.source.resolveCapabilityValidators = sinon.spy(async (capability, snapshotBlock) =>
        options.resolve ? options.resolve(snapshotBlock)
            : snapshotBlock >= firstStaked ? [{ pubkey: MINE }] : []);
    sinon.stub(h.engine, 'scheduleFallbackTick');
    return h;
}

async function flush(count = 24) {
    for (let i = 0; i < count; i++)
        await new Promise(resolve => setImmediate(resolve));
}

async function tickUntilIdle(h, ticks) {
    for (let i = 0; i < ticks; i++) {
        await h.engine.tick();
        await flush();
    }
}

describe('snapshot due scan past sets with an empty oracle_publish rotation', function () {
    afterEach(function () {
        sinon.restore();
    });

    it('reaches and checkpoints the first set with a leader behind 120 leaderless ones', async function () {
        const h = prestake();

        await tickUntilIdle(h, 6);

        const stored = [...h.rows.values()].map(row => row.block_index + 6);
        expect(stored).to.include(FIRST_STAKED);
        expect(stored.every(snapshotBlock => snapshotBlock >= FIRST_STAKED)).to.equal(true);
        // A full window of ten is read newest first, so each pass steps over ten sets.
        expect(snapshotStats.getStats(h.engine).leader_skips.empty_validator_set)
            .to.be.at.least(12);
    });

    it('reads a bounded number of sets per call while it walks the leaderless backlog', async function () {
        const firstStaked = 106 + 6 * 10 * (checkpointDue.DUE_PASS_LIMIT + 5);
        const h = prestake({ firstStaked });
        h.engine.pollTimer = setInterval(() => {}, 60000);

        expect(await h.engine.checkpointNextDue()).to.equal(false);
        clearInterval(h.engine.pollTimer);

        expect(h.source.resolveCapabilityValidators.callCount).to.equal(checkpointDue.DUE_PASS_LIMIT);
        expect(h.engine.scheduleFallbackTick.calledOnce).to.equal(true);
        expect(h.rows.size).to.equal(0);

        await tickUntilIdle(h, 3);
        const stored = [...h.rows.values()].map(row => row.block_index + 6);
        expect(stored).to.include(firstStaked);
    });

    it('still stops at a set whose rotation could not be read', async function () {
        const h = prestake({ resolve: () => unavailable() });

        await tickUntilIdle(h, 3);

        expect(h.rows.size).to.equal(0);
        expect(h.db.listUncheckpointedSnapshotBlocks.args.every(args => args[1] <= 106))
            .to.equal(true);
        expect(snapshotStats.getStats(h.engine).due_snapshot_block).to.be.at.most(106 + 9 * 6);
    });

    it('does not pass a set whose rotation read was unavailable even after empty ones', async function () {
        const h = prestake({
            resolve: block => block < 160 ? [] : block < FIRST_STAKED ? unavailable() : [{ pubkey: MINE }],
        });

        await tickUntilIdle(h, 4);

        expect(h.rows.size).to.equal(0);
        expect(h.db.listUncheckpointedSnapshotBlocks.args.every(args => args[1] <= 166))
            .to.equal(true);
    });
});
