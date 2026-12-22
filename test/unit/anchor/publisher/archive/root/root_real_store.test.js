'use strict';

// Copyright (c) 2025-2026 Dankest, LLC
// SPDX-License-Identifier: AGPL-3.0-or-later

// The round code hands its details to the real root store methods; only the database write
// is stubbed, so a spelling mismatch between the two sides fails here.

const { expect } = require('chai');
const sinon = require('sinon');
const StateAnchorPublisher = require('../../../../../../src/anchor/publisher.js');
const quarantineMethods = require('../../../../../../src/anchor/publisher/archive/quarantine.js');
const rootStore = require('../../../../../../src/anchor/publisher/archive/root/root_store.js');
const rootRound = require('../../../../../../src/anchor/publisher/archive/root/root_round.js');
const fixture = require('../../../../../fixtures/anchor_row_root.json');

const ME = '1'.repeat(64);
const LEADER = '2'.repeat(64);
const SECTION = {
    chain: 'BTC', network: 'regtest', block_index: 5, checkpoint_seq: 1, snapshot_block: 5,
    block_hash: 'a'.repeat(64), ledger_hash: 'a'.repeat(64), actions_hash: 'a'.repeat(64),
    contract_hash: 'a'.repeat(64), state_root: 'a'.repeat(64), state_root_version: 1,
    block_merkle_root: 'a'.repeat(64), block_merkle_version: 1
};

function bodyOf(count) {
    const body = { v: 1, network: 'regtest', batch_seq: 7, matches: [] };
    for (const [kind, row] of fixture.rows.slice(0, count)) {
        if (!body[kind]) body[kind] = [];
        body[kind].push(row);
    }
    return body;
}

function leaderPublisher(createBatch) {
    const rows = { matches: [{ match_id: 'm1' }], calls: [], rewards: [], bridges: [], policies: [],
        lists: [], checkpoints: [], prices: [], tombstones: [] };
    return Object.assign({}, rootRound, rootStore, quarantineMethods, {
        network: 'regtest', identity: { getPubkeyHex: () => ME, sign: () => 'sig' },
        db: { createAnchorRootBatch: createBatch, setAnchorRowQuarantine: async () => {},
            doQuery: async () => {}, pool: {} },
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
        archiveSigningSet: async () => [{ pubkey: ME, amount: '1' }, { pubkey: LEADER, amount: '1' }],
        archiveSigningSetUnresolved: () => false, claimArchiveWrapperSlot: async () => true,
        archiveWire: () => ({ b64: 'wire' }),
        verifyArchiveRows: async () => ({ ok: true, refused: [] })
    });
}

function armedRound(createBatch) {
    const round = {
        form: 2, cp: { network: 'regtest' }, rowRoot: fixture.roots[3], rowCount: 3, matchCount: 2,
        batchSeq: 7, canonical: 'c', validators: [], signatures: [], rowCountAtArm: 3,
        bodyJson: JSON.stringify(bodyOf(3)), archive_b64: 'x', signers: []
    };
    const publisher = Object.assign({}, rootRound, rootStore, {
        identity: { getPubkeyHex: () => ME, sign: () => 'sig' },
        db: { createAnchorRootBatch: createBatch, updateAnchorRootBatchAbandoned: sinon.stub().resolves() },
        peerManager: { broadcast: () => {} },
        archiveFoldSubdeadlineMs: 60000, roundTimeoutMs: 60000,
        quorumVerified: () => false,
        finishFoldArchiveRound: StateAnchorPublisher.prototype.finishFoldArchiveRound
    });
    publisher.armRootArchiveRound(round, { network: 'regtest', snapshot_block: 5 });
    return { publisher, round };
}

describe('row-root round bodies through the real root store', function () {
    it('stores the proposed body the leader builds', async function () {
        const createBatch = sinon.stub().resolves();
        const section = await leaderPublisher(createBatch).collectRootArchive([SECTION], 'regtest');
        expect(section.rowCount).to.equal(1);
        expect(createBatch.calledOnce).to.equal(true);
        expect(createBatch.firstCall.args[0]).to.include({
            network: 'regtest', rowRoot: section.rowRoot, author: ME, batchSeq: 7,
            rowCount: 1, matchCount: 1, status: 'proposed'
        });
        expect(createBatch.firstCall.args[1]).to.have.length(1);
    });

    it('stores the signed body when the round reaches quorum', async function () {
        const createBatch = sinon.stub().resolves();
        const { publisher, round } = armedRound(createBatch);
        publisher.finishFoldArchiveRound(round, round);
        await round.result;
        await new Promise(resolve => setImmediate(resolve));
        expect(createBatch.calledOnce).to.equal(true);
        expect(createBatch.firstCall.args[0]).to.include({
            network: 'regtest', rowRoot: fixture.roots[3], author: ME, batchSeq: 7,
            rowCount: 3, matchCount: 2, status: 'signed'
        });
        expect(createBatch.firstCall.args[1]).to.have.length(3);
    });
});
