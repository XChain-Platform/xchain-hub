'use strict';

// Copyright © 2025-2026 Dankest, LLC
// SPDX-License-Identifier: AGPL-3.0-or-later

const { expect } = require('chai');
const proxyquire = require('proxyquire');
const ar = require('../../../../../src/consensus/gates/anchor_reward_gate.js');

const SENDER = 'sender';
const CP_ID = {
    chain: 'BTC', network: 'regtest', block_index: 494, checkpoint_seq: 7
};

function quorumRows(){
    return { bridges: [], policies: [], checkpoints: [], prices: [], tombstones: [], lists: [] };
}

function publisher(rows, contentActive = false){
    const seen = {
        queries: [], backfills: [], memberships: [], gates: [],
        verifications: [], fullVerifications: [], rewards: []
    };
    const finalizedApply = proxyquire('../../../../../src/anchor/publisher/archive/finalized_apply.js', {
        '../../../consensus/gates/anchor_reward_gate.js': Object.assign({}, ar, {
            isArchiveRewardActive(block, network){
                seen.gates.push([block, network]);
                return false;
            }
        }),
        './content_binding/content_binding_gate.js': {
            v1ArchiveContentBindingActive: () => contentActive
        }
    });
    const pub = Object.assign({
        db: {
            async getStateCheckpointByChain(...args){
                seen.queries.push(args);
                return rows;
            }
        },
        observedArchiveCheckpoint: () => CP_ID,
        finalizedPricesWithLocalProof: async () => [],
        backfillBatch: async (...args) => seen.backfills.push(args),
        async archiveFollowerPubkeys(...args){
            seen.memberships.push(args);
            return [SENDER];
        },
        async verifyArchiveCheckpointOnChain(...args){
            seen.verifications.push(args);
            return 'verified';
        },
        async verifyFinalizedArchiveOnChain(...args){
            seen.fullVerifications.push(args);
            return pub.fullArchiveVerdict || 'verified';
        },
        recordReward: (...args) => seen.rewards.push(args)
    }, finalizedApply);
    return { pub, seen };
}

async function apply(pub, snapshotBlock){
    await pub.applyFinalized({
        batch_seq: 11, txid: 'archive-txid', snapshot_block: snapshotBlock, matches: []
    }, SENDER, [], [], quorumRows());
}

async function skipsMissingCheckpointRow(){
    const { pub, seen } = publisher([]);

    await apply(pub, 100);

    expect(seen.queries).to.deep.equal([['BTC', 'regtest', 494, 7]]);
    expect(seen.backfills).to.have.length(1);
    expect(seen.memberships).to.deep.equal([]);
    expect(seen.gates).to.deep.equal([]);
    expect(seen.verifications).to.deep.equal([]);
    expect(seen.rewards).to.deep.equal([]);
}

async function skipsMismatchedWireBlock(){
    const { pub, seen } = publisher([{ snapshot_block: 101 }]);

    await apply(pub, 100);

    expect(seen.backfills).to.have.length(1);
    expect(seen.memberships).to.deep.equal([]);
    expect(seen.gates).to.deep.equal([]);
    expect(seen.verifications).to.deep.equal([]);
    expect(seen.rewards).to.deep.equal([]);
}

async function usesLocalCheckpointBlock(){
    const { pub, seen } = publisher([{ snapshot_block: 100 }]);

    await apply(pub, '0100');

    expect(seen.memberships).to.deep.equal([[100, 'regtest', 'archive_publish']]);
    expect(seen.gates).to.deep.equal([[100, 'regtest']]);
    expect(seen.verifications).to.deep.equal([[11, 'archive-txid']]);
    expect(seen.rewards).to.deep.equal([['anchor_archive', 11, SENDER, 100, 'regtest']]);
}

async function acceptsCompleteCheckpointWithoutLookup(){
    const { pub, seen } = publisher([{ snapshot_block: 101 }]);
    pub.observedArchiveCheckpoint = () => Object.assign({}, CP_ID, { snapshot_block: 100 });

    await apply(pub, 100);

    expect(seen.queries).to.deep.equal([]);
    expect(seen.memberships).to.deep.equal([[100, 'regtest', 'archive_publish']]);
    expect(seen.gates).to.deep.equal([[100, 'regtest']]);
    expect(seen.verifications).to.deep.equal([[11, 'archive-txid']]);
    expect(seen.rewards).to.deep.equal([['anchor_archive', 11, SENDER, 100, 'regtest']]);
}

async function acceptsCompleteCheckpointWithoutStore(){
    const { pub, seen } = publisher([]);
    pub.observedArchiveCheckpoint = () => Object.assign({}, CP_ID, { snapshot_block: 100 });
    delete pub.db.getStateCheckpointByChain;

    await apply(pub, 100);

    expect(seen.queries).to.deep.equal([]);
    expect(seen.memberships).to.deep.equal([[100, 'regtest', 'archive_publish']]);
    expect(seen.gates).to.deep.equal([[100, 'regtest']]);
    expect(seen.rewards).to.deep.equal([['anchor_archive', 11, SENDER, 100, 'regtest']]);
}

async function refusesRewardForIncompleteContent(){
    const { pub, seen } = publisher([{ snapshot_block: 100 }], true);
    pub.fullArchiveVerdict = 'incomplete:chunks';

    await apply(pub, 100);

    expect(seen.verifications).to.deep.equal([]);
    expect(seen.fullVerifications).to.have.length(1);
    expect(seen.rewards).to.deep.equal([]);
}

function localCheckpointBlockTests(){
    it('skips the mirror when the stashed checkpoint row is missing', skipsMissingCheckpointRow);
    it('skips the mirror when the wire block differs from the local checkpoint', skipsMismatchedWireBlock);
    it('uses the local checkpoint block for membership, activation, and the reward key', usesLocalCheckpointBlock);
    it('accepts a complete stashed checkpoint without another lookup', acceptsCompleteCheckpointWithoutLookup);
    it('accepts a complete stashed checkpoint when no checkpoint store is injected', acceptsCompleteCheckpointWithoutStore);
    it('does not mirror a reward for an incomplete content-bound head', refusesRewardForIncompleteContent);
}

describe('applyFinalized local checkpoint block', localCheckpointBlockTests);
