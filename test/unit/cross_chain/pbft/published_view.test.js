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

// A finalized round publishes the view its signatures were made at: every published
// signature must verify over the canonical rebuilt from the published row and view.

const { expect }             = require('chai');
const CrossChainDexConsensus = require('../../../../src/cross_chain/dex_consensus');
const CrossChainBridgeEngine = require('../../../../src/cross_chain/bridge_engine');
const ValidatorIdentity      = require('../../../../src/validators/identity');

const RID = 'a'.repeat(64);

const TRANSFER_ROW = {
    transfer_id: RID, snapshot_block: 100, network: 'regtest', tick: 'XCHAIN', decimals: 8, amount: '2',
    src_chain: 'LTC', src_action_index: 7, src_address: 'source', dest_chain: 'BTC', dest_address: 'destination',
    push_generation: 0, admit_block_btc: 110, admit_block_ltc: null, admit_block_doge: null
};
const POLICY_ROW = {
    snapshot_id: RID, snapshot_block: 100, network: 'regtest', origin_chain: 'LTC', tick: 'TOKEN',
    policy_seq: 1, origin_block: 90, policy_hash: 'c'.repeat(64),
    admit_block_btc: 110, admit_block_ltc: 110, admit_block_doge: 110
};

function canonicalMatch(row, view) {
    return CrossChainBridgeEngine.prototype.canonicalMatch.call(null, row, view);
}

function pk(key) {
    return key.getPubkeyHex().toLowerCase();
}

// Five signers, the observed hub being one that leads neither view 0 nor view 1, unless
// `selfLeads` names the view it must lead. The round is opened through propose().
async function openRound(template, idField, selfLeads) {
    let keys = [1, 2, 3, 4, 5].map((n) => new ValidatorIdentity(String(10 + n).repeat(32)));
    let validators = keys.map((k) => ({ pubkey: pk(k), source: pk(k), weight: '1' }));
    let leaderAt = (view) => {
        let leader = CrossChainDexConsensus.prototype.leaderFor(RID, validators, view);
        return keys.find((k) => pk(k) === leader);
    };
    let self = selfLeads !== undefined ? leaderAt(selfLeads)
        : keys.find((k) => k !== leaderAt(0) && k !== leaderAt(1));
    let sent = [];
    let engine = {
        hub: { p2pConfig: {} },
        peerManager: { broadcast: (type, data) => sent.push({ type, data }) },
        identity: self,
        capSnapshot: null,
        canonicalMatch,
        persistCapabilitySnapshot: async () => 1,
        validateProposedMatch: async () => true
    };
    let consensus = new CrossChainDexConsensus(engine, { idField });
    let finalized = [];
    consensus.on('match:finalized', (event) => finalized.push(event));
    let row = (second) => Object.assign({}, template, { effective_time: second });
    await consensus.propose(RID, { row: row(1700000000), snapshot: { validators } });
    let others = keys.filter((k) => k !== self);
    return { consensus, engine, leaderAt, self, others, sent, finalized, leaderRow: row(1700000001) };
}

function proposal(round, row, view) {
    let leader = round.leaderAt(view);
    return { data: { matchId: RID, view, row, sig_pubkey: pk(leader), sig: leader.sign(canonicalMatch(row, view)) } };
}

function prepare(row, view, key) {
    return { data: { matchId: RID, view, sig_pubkey: pk(key), sig: key.sign(canonicalMatch(row, view)) } };
}

function commit(round, row, view, key) {
    let canonical = canonicalMatch(row, view);
    return { data: { matchId: RID, view, sig_pubkey: pk(key), sig: key.sign(canonical),
        commit_sig: key.sign(round.consensus.commitPayload(canonical)) } };
}

function viewChange(round, view, key) {
    return { data: { matchId: RID, view, sig_pubkey: pk(key),
        sig: key.sign(round.consensus.controlPayload(round.consensus.controlTags.vc, RID, view)) } };
}

function newView(round, view) {
    let leader = round.leaderAt(view);
    return { data: { matchId: RID, view, sig_pubkey: pk(leader),
        sig: leader.sign(round.consensus.controlPayload(round.consensus.controlTags.nv, RID, view)) } };
}

// Take the leader's row of `view`, then the PREPAREs of two peers: a prepared follower.
async function prepareFollower(round, view) {
    let peers = round.others.filter((k) => k !== round.leaderAt(view)).slice(0, 2);
    await round.consensus.handlePropose(proposal(round, round.leaderRow, view));
    for (let key of peers) round.consensus.handlePrepare(prepare(round.leaderRow, view, key));
    return [round.leaderAt(view), ...peers];
}

function deliverCommits(round, view, voters) {
    for (let key of voters) round.consensus.handleCommit(commit(round, round.leaderRow, view, key));
}

function expectPublished(round, view) {
    expect(round.finalized, 'finalized rounds').to.have.length(1);
    let event = round.finalized[0];
    let verifying = (at) => event.signatures.filter((s) =>
        ValidatorIdentity.verify(canonicalMatch(event.row, at), s.sig, s.pubkey)).length;
    expect(event.signatures).to.have.length(4);
    expect(verifying(event.view), 'signatures verifying at the published view ' + event.view).to.equal(4);
    expect(event.view).to.equal(view);
    let cached = round.consensus.finalizedRows.get(RID);
    expect(cached.view, 'view served to a straggler').to.equal(view);
}

// Lead view 1 with a proposal of view 0 still undelivered, or still being validated.
async function leadViewOne(duringTheMove) {
    let pending = round.consensus.pending.get(RID);
    pending.row.effective_time = Math.floor(Date.now() / 1000) + 86400;
    let ownRow = pending.row;
    let moving = duringTheMove ? round.consensus.handlePropose(duringTheMove) : null;
    round.consensus.onRoundTimeout(RID);
    for (let key of round.others) round.consensus.handleViewChange(viewChange(round, 1, key));
    await new Promise((resolve) => setImmediate(resolve));
    return { pending, ownRow, moving };
}

// Split by path under one title, so each block stays inside the function length limit.
let round = null;

async function stopRound() {
    if (round) await round.consensus.stop();
    round = null;
}

describe('CrossChainDexConsensus published view', function () {
    afterEach(stopRound);

    it('publishes view 0 when no timer fires', async function () {
        round = await openRound(TRANSFER_ROW, 'transfer_id');
        let voters = await prepareFollower(round, 0);
        deliverCommits(round, 0, voters);
        expectPublished(round, 0);
    });

    it('publishes view 0 when the round timer fires before the last view 0 commits', async function () {
        round = await openRound(TRANSFER_ROW, 'transfer_id');
        let voters = await prepareFollower(round, 0);
        round.consensus.onRoundTimeout(RID);
        expect(round.consensus.pending.get(RID).view).to.equal(1);
        deliverCommits(round, 0, voters);
        expectPublished(round, 0);
    });

    it('publishes view 0 when the round timer fires while the proposal is validated', async function () {
        round = await openRound(TRANSFER_ROW, 'transfer_id');
        round.engine.validateProposedMatch = async () => {
            round.consensus.onRoundTimeout(RID);
            return true;
        };
        let voters = await prepareFollower(round, 0);
        expect(round.consensus.pending.get(RID).view).to.equal(1);
        deliverCommits(round, 0, voters);
        expectPublished(round, 0);
    });
});

describe('CrossChainDexConsensus published view', function () {
    afterEach(stopRound);

    it('publishes view 0 when a view change quorum moves a hub that does not lead the new view', async function () {
        round = await openRound(TRANSFER_ROW, 'transfer_id');
        let voters = await prepareFollower(round, 0);
        for (let key of round.others) round.consensus.handleViewChange(viewChange(round, 1, key));
        expect(round.consensus.pending.get(RID).view).to.equal(1);
        deliverCommits(round, 0, voters);
        expectPublished(round, 0);
    });

    it('publishes view 0 when NEW_VIEW moves the hub before the last view 0 commits', async function () {
        round = await openRound(TRANSFER_ROW, 'transfer_id');
        let voters = await prepareFollower(round, 0);
        // Record the votes without the tally, so the view moves through NEW_VIEW alone.
        round.consensus.pending.get(RID).viewChanges.set(1, new Set(round.others.map(pk)));
        round.consensus.handleNewView(newView(round, 1));
        expect(round.consensus.pending.get(RID).view).to.equal(1);
        deliverCommits(round, 0, voters);
        expectPublished(round, 0);
    });
});

describe('CrossChainDexConsensus published view', function () {
    afterEach(stopRound);

    it('publishes view 1 when a follower finishes under the leader of view 1', async function () {
        round = await openRound(TRANSFER_ROW, 'transfer_id');
        await prepareFollower(round, 0);
        round.consensus.onRoundTimeout(RID);
        for (let key of round.others) round.consensus.handleViewChange(viewChange(round, 1, key));
        let voters = await prepareFollower(round, 1);
        deliverCommits(round, 1, voters);
        expectPublished(round, 1);
    });

    it('publishes view 1 when this hub leads view 1 and proposes again', async function () {
        round = await openRound(TRANSFER_ROW, 'transfer_id', 1);
        round.leaderRow = round.consensus.pending.get(RID).row;
        round.leaderRow.effective_time = Math.floor(Date.now() / 1000) + 86400;
        round.consensus.onRoundTimeout(RID);
        for (let key of round.others) round.consensus.handleViewChange(viewChange(round, 1, key));
        await new Promise((resolve) => setImmediate(resolve));
        expect(round.sent.some((m) => m.type === round.consensus.types.PROPOSE && m.data.view === 1)).to.equal(true);
        let voters = round.others.slice(0, 3);
        for (let key of voters) round.consensus.handlePrepare(prepare(round.leaderRow, 1, key));
        deliverCommits(round, 1, voters);
        expectPublished(round, 1);
    });

    it('publishes view 0 when the leader row equals the own row and nothing is adopted', async function () {
        round = await openRound(TRANSFER_ROW, 'transfer_id');
        let own = round.consensus.pending.get(RID);
        round.leaderRow = Object.assign({}, own.row);
        let voters = await prepareFollower(round, 0);
        expect(own.row, 'own row kept').to.not.equal(round.leaderRow);
        round.consensus.onRoundTimeout(RID);
        deliverCommits(round, 0, voters);
        expectPublished(round, 0);
    });
});

describe('CrossChainDexConsensus published view', function () {
    afterEach(stopRound);

    it('keeps view 1 when a proposal of view 0 reaches the leader of view 1', async function () {
        round = await openRound(TRANSFER_ROW, 'transfer_id', 1);
        let stale = proposal(round, round.leaderRow, 0);
        let { pending, ownRow } = await leadViewOne(null);
        await round.consensus.handlePropose(stale);
        expect(pending.row).to.equal(ownRow);
        round.leaderRow = ownRow;
        deliverCommits(round, 1, round.others.slice(0, 3));
        for (let key of round.others.slice(0, 3)) round.consensus.handlePrepare(prepare(ownRow, 1, key));
        expectPublished(round, 1);
    });

    it('publishes view 0 when a proposal of view 0 passes validation after this hub led view 1', async function () {
        round = await openRound(TRANSFER_ROW, 'transfer_id', 1);
        let release;
        round.engine.validateProposedMatch = () => new Promise((resolve) => { release = resolve; });
        let { pending, moving } = await leadViewOne(proposal(round, round.leaderRow, 0));
        release(true);
        await moving;
        expect(pending.view).to.equal(1);
        expect(pending.canonical).to.equal(canonicalMatch(round.leaderRow, 0));
        let voters = round.others.slice(0, 3);
        for (let key of voters) round.consensus.handlePrepare(prepare(round.leaderRow, 0, key));
        deliverCommits(round, 0, round.others);
        expectPublished(round, 0);
    });
});

describe('CrossChainDexConsensus published view', function () {
    afterEach(stopRound);

    it('publishes the proven view when FINAL_SYNC finishes a round that moved on', async function () {
        round = await openRound(TRANSFER_ROW, 'transfer_id');
        round.consensus.onRoundTimeout(RID);
        let signatures = round.others.map((key) => ({ pubkey: pk(key), sig: key.sign(canonicalMatch(round.leaderRow, 0)) }));
        await round.consensus.handleFinalSync({ data: { matchId: RID, row: round.leaderRow, signatures, view: 0 } });
        expectPublished(round, 0);
    });

    it('publishes view 1 when FINAL_SYNC proves view 1 to a hub still at view 0', async function () {
        round = await openRound(TRANSFER_ROW, 'transfer_id');
        expect(round.consensus.pending.get(RID).view).to.equal(0);
        let signatures = round.others.map((key) => ({ pubkey: pk(key), sig: key.sign(canonicalMatch(round.leaderRow, 1)) }));
        await round.consensus.handleFinalSync({ data: { matchId: RID, row: round.leaderRow, signatures, view: 1 } });
        expectPublished(round, 1);
    });

    it('publishes view 0 of a policy snapshot when the timer fires before the last commits', async function () {
        round = await openRound(POLICY_ROW, 'snapshot_id');
        let voters = await prepareFollower(round, 0);
        round.consensus.onRoundTimeout(RID);
        deliverCommits(round, 0, voters);
        expectPublished(round, 0);
    });
});
