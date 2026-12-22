'use strict';

// Copyright © 2025-2026 Dankest, LLC
// SPDX-License-Identifier: AGPL-3.0-or-later

const { expect } = require('chai');
const sinon = require('sinon');
const proxyquire = require('proxyquire');
const quarantineMethods = require('../../../../../../src/anchor/publisher/archive/quarantine.js');
const rootRound = require('../../../../../../src/anchor/publisher/archive/root/root_round.js');
const { prepareBundleFoldArchive } = require('../../../../../../src/anchor/publisher/fold/adoption.js');

const ME = '1'.repeat(64);
const LEADER = '2'.repeat(64);
const SECTION = {
    chain: 'BTC', network: 'regtest', block_index: 5, checkpoint_seq: 1, snapshot_block: 5,
    block_hash: 'a'.repeat(64), ledger_hash: 'a'.repeat(64), actions_hash: 'a'.repeat(64),
    contract_hash: 'a'.repeat(64), state_root: 'a'.repeat(64), state_root_version: 1,
    block_merkle_root: 'a'.repeat(64), block_merkle_version: 1
};

const { foldPublisherMethods } = proxyquire('../../../../../../src/anchor/publisher/canonical_forms.js', {
    './archive/root/row_root.js': { publisherRowRootGateReady: async () => true }
});

// `hold` true parks the self-verification until the test calls `release`, so a slow
// verification needs no sleep: the 20 ms deadline fires while it is parked.
function rootLeader(hold) {
    const rows = { matches: [{ match_id: 'm1' }], calls: [], rewards: [], bridges: [], policies: [],
        lists: [], checkpoints: [], prices: [], tombstones: [] };
    const calls = { claimed: [], proposed: [], collected: null, release: () => {} };
    const parked = new Promise(resolve => { calls.release = resolve; });
    const publisher = Object.assign({}, foldPublisherMethods, rootRound, quarantineMethods, {
        network: 'regtest', archiveFoldSubdeadlineMs: 20, roundTimeoutMs: 30000,
        identity: { getPubkeyHex: () => ME, sign: () => 'sig' },
        db: { setAnchorRowQuarantine: async () => {}, doQuery: async () => {}, pool: {} },
        refreshOwnArchiveSeqFloor: async () => {}, gatherArchiveRows: async () => rows,
        orderedBundleSections: group => group, cpFromRow: row => row, getLiveArchiveIntent: async () => null,
        archiveRoundIntentHeld: () => false, getNextBatchSeq: async () => 7,
        ownArchiveSeqFloorUnknown: () => false, foldSeqSpentByOwnAddress: () => false,
        resolveArchiveRewardSources: async () => [], archiveEmptyAfterResolution: () => false,
        buildArchive: async () => ({
            json: JSON.stringify({ v: 1, network: 'regtest', batch_seq: 7, matches: rows.matches }),
            count: rows.matches.length
        }),
        trimTrailingArchiveRows: () => false,
        hub: { resolveDogeLatestBlock: async () => 1000 },
        archiveSigningSet: async () => [{ pubkey: ME, amount: '1' }, { pubkey: LEADER, amount: '1' }],
        archiveSigningSetUnresolved: () => false,
        claimArchiveWrapperSlot: async canonical => { calls.claimed.push(canonical); return true; },
        archiveWire: () => ({ b64: 'wire' }),
        verifyArchiveRows: async () => {
            if (hold) await parked;
            return { ok: true, refused: [] };
        },
        storeProposedRootArchive: async value => calls.proposed.push(value)
    });
    const collect = publisher.collectRootArchive;
    publisher.collectRootArchive = function (...args) {
        calls.collected = collect.apply(this, args);
        return calls.collected;
    };
    return { publisher, calls };
}

describe('row-root leader fold deadline', function () {
    it('returns a section when verification finishes inside the deadline', async function () {
        const { publisher, calls } = rootLeader(false);
        const section = await publisher.collectFoldArchive([SECTION], 'regtest');
        expect(section && section.form).to.equal(2);
        expect(calls.claimed).to.have.length(1);
        expect(calls.proposed).to.have.length(1);
    });

    it('yields no archive section when verification is slower than the deadline', async function () {
        const { publisher, calls } = rootLeader(true);
        expect(await publisher.collectFoldArchive([SECTION], 'regtest')).to.equal(null);
        calls.release();
        await calls.collected;
    });

    it('claims no wrapper slot and stores no body when the slow verification finishes late', async function () {
        const { publisher, calls } = rootLeader(true);
        expect(await publisher.collectFoldArchive([SECTION], 'regtest')).to.equal(null);
        calls.release();
        expect(await calls.collected).to.equal(null);
        expect(calls.claimed).to.deep.equal([]);
        expect(calls.proposed).to.deep.equal([]);
    });

    it('publishes the checkpoints alone, arming no archive round, when verification is slow', async function () {
        const { publisher, calls } = rootLeader(true);
        publisher.findExistingBundle = async () => null;
        publisher.armRootArchiveRound = sinon.stub();
        publisher.armFoldArchiveRound = sinon.stub();
        expect(await prepareBundleFoldArchive(publisher, [SECTION], 'regtest', 5, true)).to.equal(null);
        expect(publisher.armRootArchiveRound.called).to.equal(false);
        expect(publisher.armFoldArchiveRound.called).to.equal(false);
        calls.release();
        await calls.collected;
    });

    it('refreshes the own seq floor once, before the deadline starts', async function () {
        const { publisher } = rootLeader(false);
        publisher.refreshOwnArchiveSeqFloor = sinon.stub().resolves();
        await publisher.collectFoldArchive([SECTION], 'regtest');
        expect(publisher.refreshOwnArchiveSeqFloor.calledOnce).to.equal(true);
    });
});
