'use strict';

// Copyright © 2025–2026 Dankest, LLC
// Based on XChain Platform by Dankest, LLC – https://dankest.llc
//
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// This file is part of XChain Platform. Licensed under the GNU Affero
// General Public License v3.0 or later; see LICENSE.md. A commercial
// license (without AGPL source-disclosure terms) is available -
// contact legal@dankest.llc.
//
// StateAnchorPublisher: an archived reward row's height and round are bounded before
// a co-sign, and a FINALIZED back-fill stamps only reward rows the body this hub
// verified carries, keyed by a strict whole-number round.

const { expect } = require('chai');
const canonicalForms = require('../../../../../src/anchor/publisher/canonical_forms.js');
const {
    matchRow, buildMesh, observeV1Archive, rewardRow, srcOf, registerMeshHooks
} = require('../../../../helpers/anchor_mesh.js');

const TIP = 100;
const SEQ = 3;
const TXID = 'dogetx_reward_backfill';

describe('StateAnchorPublisher archived reward bounds', function () {
    registerMeshHooks();
    describe('verifyArchivedReward honest rows', registerHonestVerifyCases);
    describe('verifyArchivedReward hostile rows', registerHostileVerifyCases);
    describe('leader self-verify of a row above its own tip', registerSelfVerifyTipCase);
    describe('FINALIZED reward back-fill', registerBackfillTieCases);
    describe('back-fill round shape', registerBackfillShapeCases);
});

// A body reward serialized the way the honest builder does, at the frozen or legacy amount.
function bodyReward(node, pk, over) {
    over = over || {};
    let row = rewardRow(pk, Object.assign({ reward_type: 'anchor_bundle', round_number: 90, block_index: 90 }, over));
    let rr = canonicalForms.serializeReward(row, srcOf(pk));
    rr.amount = node.pub.expectedArchivedRewardAmount(rr, node.pub.network);
    return Object.assign(rr, over.raw || {});
}

function pair() {
    let bus = buildMesh(2, { btcBlock: TIP, capabilitySets: {} });
    return { bus, follower: bus.nodes[0], leader: bus.nodes[1] };
}

function registerHonestVerifyCases() {
    it('accepts a bundle reward whose round is its height, at or below the tip', async function () {
        let { bus, follower, leader } = pair();
        let rr = bodyReward(follower, leader.pubkey);
        expect(await follower.pub.verifyArchivedReward(rr, { network: bus.network })).to.equal(true);
    });

    it('accepts an anchor_archive reward whose round is a batch seq, not a height', async function () {
        let { bus, follower, leader } = pair();
        let rr = bodyReward(follower, leader.pubkey, { reward_type: 'anchor_archive', round_number: 4, block_index: 95 });
        expect(await follower.pub.verifyArchivedReward(rr, { network: bus.network })).to.equal(true);
    });

    it('accepts a quarantine re-verify of a held row, which passes only the network', async function () {
        let { bus, follower, leader } = pair();
        let rr = bodyReward(follower, leader.pubkey, { block_index: 80, round_number: 80 });
        expect(await follower.pub.verifyArchivedReward(rr, { network: bus.network })).to.equal(true);
    });
}

function registerHostileVerifyCases() {
    it('refuses a reward height above this hub\'s tip, as a deferral rather than a quarantine', async function () {
        let { bus, follower, leader } = pair();
        let rr = bodyReward(follower, leader.pubkey, { round_number: 900000, block_index: 900000 });
        follower.pub._archiveVerificationQuarantinable = true;
        expect(await follower.pub.verifyArchivedReward(rr, { network: bus.network })).to.equal(false);
        expect(follower.pub._archiveVerificationQuarantinable).to.equal(false);
    });

    it('refuses a bundle reward whose round is not its height', async function () {
        let { bus, follower, leader } = pair();
        let rr = bodyReward(follower, leader.pubkey, { round_number: 77, block_index: 90 });
        expect(await follower.pub.verifyArchivedReward(rr, { network: bus.network })).to.equal(false);
    });

    for (const [label, raw] of [
        ['a negative round', { round_number: -1 }],
        ['a fractional height', { block_index: 90.5, round_number: 90.5 }],
        ['a string height', { block_index: '90', round_number: '90' }],
        ['an unsafe round', { round_number: 2 ** 60, block_index: 2 ** 60 }]
    ]) {
        it('refuses ' + label + ' before any set read', async function () {
            let { bus, follower, leader } = pair();
            let rr = bodyReward(follower, leader.pubkey, { raw });
            let reads = 0;
            let resolve = follower.pub.resolveCapabilitySet;
            follower.pub.resolveCapabilitySet = function (...args) { reads++; return resolve.apply(this, args); };
            expect(await follower.pub.verifyArchivedReward(rr, { network: bus.network })).to.equal(false);
            expect(reads, 'no capability read at a body-chosen height').to.equal(0);
        });
    }
}

// The cost side of a non-quarantinable refusal: a built body whose reward sits above the
// verifier's tip defers the whole round and names no row to quarantine.
function registerSelfVerifyTipCase() {
    async function builtBody(node, height) {
        let row = rewardRow(node.pubkey, { reward_type: 'anchor_bundle', round_number: height, block_index: height });
        row.amount = node.pub.expectedArchivedRewardAmount(row, node.pub.network);
        let built = await node.pub.buildArchive(node.pub.network, 1, [], TIP, [], [{ row, source: srcOf(node.pubkey) }], {});
        return JSON.parse(built.json);
    }

    it('verifies a built body whose reward is at the tip', async function () {
        let { follower } = pair();
        let verdict = await follower.pub.verifyArchiveRows(await builtBody(follower, TIP), TIP, follower.pub.network);
        expect(verdict.ok).to.equal(true);
    });

    it('defers a built body whose reward is above the tip, quarantining nothing', async function () {
        let { follower } = pair();
        let verdict = await follower.pub.verifyArchiveRows(await builtBody(follower, 900000), TIP, follower.pub.network);
        expect(verdict.ok).to.equal(false);
        expect(verdict.refused).to.deep.equal([]);
    });
}

function finalized(follower, leader, rewards) {
    let matches = [matchRow('m1', 'finalized')];
    return { data: {
        batch_seq: SEQ, txid: TXID, snapshot_block: TIP, matches, calls: [], rewards,
        sig_pubkey: leader.pubkey,
        sig: leader.identity.sign(follower.pub.finalizedCanonical(SEQ, TXID, matches.length))
    }};
}

// A follower that observed the leader's election for SEQ and holds one pending reward row.
function meshWithPendingReward(round) {
    let { bus, follower, leader } = pair();
    let held = rewardRow(leader.pubkey,
        { reward_type: 'anchor_bundle', round_number: round, block_index: round, round_qualifier: 0 });
    follower.db.rewardRows.push(held);
    observeV1Archive(follower, bus, SEQ, leader, TXID);
    return { follower, leader, held };
}

function announced(leader, round) {
    return [{ reward_type: 'anchor_bundle', round_number: round, validator_pubkey: leader.pubkey, round_qualifier: 0 }];
}

function registerBackfillTieCases() {
    it('stamps a reward row the co-signed body carries', async function () {
        let { follower, leader, held } = meshWithPendingReward(90);
        follower.pub.recordObservedArchiveContent(SEQ, leader.pubkey, {
            matches: [{ match_id: 'm1' }],
            rewards: [canonicalForms.serializeReward(held, srcOf(leader.pubkey))]
        });
        await follower.pub.handleFinalized(finalized(follower, leader, announced(leader, 90)));
        expect(follower.db.matches[0].archived_status).to.equal('finalized');
        expect(held.batch_seq, 'the carried reward is stamped').to.equal(SEQ);
    });

    it('stamps no reward row on a hub that holds no verified body for the batch', async function () {
        let { follower, leader, held } = meshWithPendingReward(90);
        await follower.pub.handleFinalized(finalized(follower, leader, announced(leader, 90)));
        expect(follower.db.matches[0].archived_status, 'the match back-fill still lands').to.equal('finalized');
        expect(held.batch_seq, 'an unverified reward stays pending').to.equal(null);
    });
}

async function backfillOneReward(round) {
    let { follower, leader } = pair();
    let held = rewardRow(leader.pubkey, { reward_type: 'anchor_bundle', round_number: 0, block_index: 0, round_qualifier: 0 });
    follower.db.rewardRows.push(held);
    await follower.pub.backfillBatch(SEQ, [], TXID, [],
        [{ reward_type: 'anchor_bundle', round_number: round, validator_pubkey: leader.pubkey, round_qualifier: 0 }],
        [], [], [], [], [], []);
    return held;
}

function registerBackfillShapeCases() {
    for (const [label, round] of [['an empty-string round', ''], ['a numeric-string round', '0'],
                                  ['a fractional round', 0.5], ['a null round', null]]) {
        it('skips ' + label, async function () {
            let held = await backfillOneReward(round);
            expect(held.batch_seq, 'a coerced round stamps nothing').to.equal(null);
        });
    }

    it('still stamps the whole-number round an honest leader names', async function () {
        let held = await backfillOneReward(0);
        expect(held.batch_seq).to.equal(SEQ);
    });
}
