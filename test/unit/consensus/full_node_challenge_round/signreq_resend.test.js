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

const sinon        = require('sinon');
const { expect }   = require('chai');
const proxyquire   = require('proxyquire');
const EventEmitter = require('events');
const fs           = require('fs');
const os           = require('os');
const path         = require('path');
const eq           = require('../../../../src/consensus/equivocation_header.js');
const { getLogger } = require('../../../../src/observability');

const V1 = 'a'.repeat(64);
const V2 = 'b'.repeat(64);
const P1 = 'c'.repeat(64);
const ANSWER = 'deadbeef';
const SEED = 'ab'.repeat(32);
const block = { tx: [{ vout: [{ scriptPubKey: { hex: ANSWER } }] }] };

let axiosStub, verifyStub, FullNodeChallengeRound, clock, warn;

function loadModule() {
    axiosStub = { post: sinon.stub() };
    const Identity = function () {};
    verifyStub = sinon.stub().returns(true);
    Identity.verify = verifyStub;
    FullNodeChallengeRound = proxyquire('../../../../src/consensus/full_node_challenge_round', {
        axios: axiosStub,
        '../validators/identity.js': Identity,
    });
}

function wireRpc(tip) {
    axiosStub.post.callsFake(async (url, body) => {
        const m = body.method;
        if (m === 'getblockhashes') {
            const bi = body.params && body.params.block_index !== undefined ? body.params.block_index : tip;
            return { data: { result: { block_index: bi, ledger_hash: SEED } } };
        }
        if (m === 'getfullnodeverifiers') return { data: { result: { validators: [] } } };
        if (m === 'getblockhash')         return { data: { result: 'HASH' } };
        if (m === 'getblock')             return { data: { result: block } };
        return { data: { result: null } };
    });
}

// The stub signature names its signer and the exact bytes signed, so a check can
// tell which canonical a signature covers.
const signOf = (pk, msg) => 'sig:' + pk + ':' + msg;

function makeHub(pubkey) {
    const pm = new EventEmitter();
    pm.broadcast = sinon.stub();
    return {
        peerManager: pm,
        identity: { getPubkeyHex: () => pubkey, sign: (msg) => signOf(pubkey, msg) },
        capabilitySnapshot: { getSnapshot: sinon.stub().resolves({ validators: [{ pubkey: V1 }, { pubkey: P1 }] }) },
        network: 'regtest',
        p2pConfig: {
            HUB_DATA_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'fnc-resend-')),
            FULLNODE: { POLL_MS: 30000, COLLECT_MS: 20000, BTC_RPC: 'http://coin' },
            cross_chain: { chains: { BTC: { rpc: 'http://coin' } } },
            BTC_INDEXER_URL: 'http://ix',
        },
    };
}

async function startEngine(pubkey, tip) {
    wireRpc(tip);
    const eng = new FullNodeChallengeRound(makeHub(pubkey));
    eng.broadcastFn = sinon.stub().resolves({ txid: 'TX1' });
    await eng.runEpoch(288, tip);
    return eng;
}

function answerFrom(eng, pk) {
    const st = eng.rounds.get(288);
    return { epoch: 288, challengeId: st.challengeId, answer_digest: eng.answerDigest(st.challengeId, pk, ANSWER), sig_pubkey: pk, sig: 's' };
}

// Two verifiers, so quorum is 2 and the leader's own signature alone never finalizes.
// Returns { leader, follower } with the claimant's answer already collected on both.
async function startPair() {
    process.env.FULLNODE_GENESIS_VERIFIERS = V1 + ',' + V2;
    const probe = await startEngine(V1, 290);
    const leaderPk = probe.electedLeader(probe.rounds.get(288));
    const followerPk = leaderPk === V1 ? V2 : V1;
    const leader = await startEngine(leaderPk, 290);
    const follower = await startEngine(followerPk, 290);
    for (const e of [leader, follower]) for (const pk of [V1, P1]) e.onAnswer(answerFrom(e, pk));
    return { leader, follower };
}

function signReqCalls(eng) {
    return eng.peerManager.broadcast.getCalls().filter(c => c.args[0] === 'XNODE_SIGN_REQ');
}

const reasonsOf = () => warn.getCalls().map(c => /reason=([a-z-]+)/.exec(String(c.args[0]))).filter(Boolean).map(m => m[1]);

async function droppedSignReqResent() {
    const { leader, follower } = await startPair();
    await leader.closeCollection(288);
    expect(signReqCalls(leader)).to.have.length(1);          // the first send is lost on the wire
    expect(leader.broadcastFn.called).to.equal(false);

    clock.tick(60000);
    expect(leader.resendSignReq(288, leader.rounds.get(288), 295)).to.equal(true);
    const calls = signReqCalls(leader);
    expect(calls).to.have.length(2);

    // From here a signature verifies only over the exact canonical it was made on.
    verifyStub.callsFake((msg, sig, pk) => sig === signOf(pk, msg));
    await follower.onSignReq(calls[1].args[1]);              // the repeat arrives
    const sign = follower.peerManager.broadcast.getCalls().find(c => c.args[0] === 'XNODE_SIGN');
    expect(sign, 'follower answers the repeat with its signature').to.exist;
    const st = leader.rounds.get(288);
    const leaderCanon = leader.verdictCanonical(st.challengeId, 288, st.passList.slice().sort());
    expect(sign.args[1].sig, 'follower signed the leader canonical').to.equal(signOf(follower.identity.getPubkeyHex(), leaderCanon));
    await leader.onSign(sign.args[1]);
    expect(st.sigs.size, 'the follower signature counted').to.equal(2);
    expect(leader.broadcastFn.calledOnce, 'verdict broadcast once quorum is met').to.equal(true);
}

async function tickDrivesResend() {
    const { leader } = await startPair();
    await leader.closeCollection(288);
    wireRpc(292);
    clock.tick(60000);
    await leader.tick();
    expect(signReqCalls(leader)).to.have.length(2);
}

async function resendIsBounded() {
    const { leader } = await startPair();
    await leader.closeCollection(288);
    const st = leader.rounds.get(288);
    expect(leader.resendSignReq(288, st, 295), 'too soon after the first send').to.equal(false);
    for (let i = 0; i < 3; i++) {
        clock.tick(60000);
        expect(leader.resendSignReq(288, st, 295)).to.equal(true);
    }
    clock.tick(60000);
    expect(leader.resendSignReq(288, st, 295), 'fixed count reached').to.equal(false);
    expect(signReqCalls(leader)).to.have.length(4);

    const { leader: l2 } = await startPair();
    await l2.closeCollection(288);
    clock.tick(60000);
    expect(l2.resendSignReq(288, l2.rounds.get(288), 288 + 25), 'window closed').to.equal(false);
}

async function resendStopsAtQuorumOrFinal() {
    const { leader } = await startPair();
    await leader.closeCollection(288);
    const st = leader.rounds.get(288);
    clock.tick(60000);
    st.finalized = true;
    expect(leader.resendSignReq(288, st, 295)).to.equal(false);
    st.finalized = false;
    st.sigs.set('f'.repeat(64), 'sig');
    expect(leader.resendSignReq(288, st, 295)).to.equal(false);
}

async function resendIsByteIdentical() {
    const { leader } = await startPair();
    await leader.closeCollection(288);
    const st = leader.rounds.get(288);
    const sigBefore = st.sigs.get(leader.identity.getPubkeyHex());
    for (let i = 0; i < 3; i++) { clock.tick(60000); leader.resendSignReq(288, st, 295); }
    // A repeated close must not rebuild the proposal either.
    st.leadRank = 0;
    await leader.closeCollection(288);

    const calls = signReqCalls(leader);
    const wires = calls.map(c => JSON.stringify(c.args[1]));
    expect(wires).to.have.length(4);
    expect(new Set(wires).size, 'every send is the same bytes').to.equal(1);

    const canon = calls.map(c => leader.verdictCanonical(c.args[1].challengeId, c.args[1].epoch, c.args[1].passList.slice().sort()));
    expect(new Set(canon).size, 'one signed canonical for the epoch').to.equal(1);
    expect(eq.isEquivHeaderActive(288, 'regtest')).to.equal(true);
    expect(canon[0].startsWith('EQUIV|')).to.equal(true);
    expect(st.sigs.get(leader.identity.getPubkeyHex()), 'own signature never re-made').to.equal(sigBefore);
    expect(Object.isFrozen(calls[0].args[1])).to.equal(true);
}

async function everyAnswerDropLogsReason() {
    const { leader } = await startPair();
    const st = leader.rounds.get(288);
    const good = answerFrom(leader, P1);
    st.answers.clear();
    const bads = [
        Object.assign({}, good, { epoch: 999 }),
        Object.assign({}, good, { sig_pubkey: 'd'.repeat(64) }),
        Object.assign({}, good, { challengeId: 'x' }),
        Object.assign({}, good, { answer_digest: 'zz' }),
    ];
    for (const bad of bads) { clock.tick(61000); leader.onAnswer(bad); }
    verifyStub.returns(false);
    clock.tick(61000); leader.onAnswer(good);
    verifyStub.returns(true);
    // claimantSet admits only 64-hex keys, so a malformed claimant is placed directly.
    st.claimants.add('zz');
    clock.tick(61000); leader.onAnswer(Object.assign({}, good, { sig_pubkey: 'zz' }));
    st.finalized = true;
    clock.tick(61000); leader.onAnswer(good);
    expect(reasonsOf()).to.deep.equal(['no-round', 'not-staked-claimant', 'challenge-mismatch', 'bad-digest-shape',
        'bad-signature', 'bad-pubkey-shape', 'round-finalized']);
}

async function everySignReqDropLogsReason() {
    const { leader, follower } = await startPair();
    const fst = follower.rounds.get(288);
    const req = () => ({ epoch: 288, challengeId: fst.challengeId, target: 188, passList: [P1], sig_pubkey: leader.identity.getPubkeyHex() });
    const drop = async (mutate) => { clock.tick(61000); const r = req(); mutate(r); await follower.onSignReq(r); };

    await drop(r => { r.epoch = 999; });
    await drop(r => { r.challengeId = 'x'; });
    await drop(r => { r.sig_pubkey = 'e'.repeat(64); });
    await drop(r => { r.sig_pubkey = follower.identity.getPubkeyHex(); });
    await drop(r => { r.passList = ['e'.repeat(64)]; });
    await drop(r => { r.passList = []; });
    const saved = new Map(fst.answers);
    fst.answers.delete(P1);
    await drop(() => {});
    fst.answers = new Map(saved).set(P1, '0'.repeat(64));
    await drop(() => {});
    fst.answers = saved;
    fst.myAnswer = null;
    follower.computeAnswer = async () => { throw new Error('rpc down'); };
    await drop(() => {});
    follower.computeAnswer = FullNodeChallengeRound.prototype.computeAnswer;
    follower.coinRpcUrl = '';
    await drop(() => {});
    fst.finalized = true;
    await drop(() => {});
    expect(reasonsOf()).to.deep.equal([
        'no-round', 'challenge-mismatch', 'sender-not-eligible', 'sender-not-elected-leader',
        'outsider-in-pass-list', 'pass-list-omits-confirmed-claimant', 'pass-entry-has-no-answer',
        'pass-entry-digest-mismatch', 'own-answer-failed', 'no-coin-rpc', 'round-finalized']);
}

async function notEligibleNamesReason() {
    const { follower } = await startPair();
    follower.identity = { getPubkeyHex: () => 'f'.repeat(64), sign: () => 's' };
    await follower.onSignReq({ epoch: 288, challengeId: follower.rounds.get(288).challengeId, passList: [], sig_pubkey: V1 });
    expect(reasonsOf()).to.deep.equal(['not-eligible-verifier']);
}

async function dropLogIsRateLimited() {
    const { leader } = await startPair();
    const bad = Object.assign(answerFrom(leader, P1), { epoch: 999 });
    leader.onAnswer(bad); leader.onAnswer(bad); leader.onAnswer(bad);
    expect(warn.callCount).to.equal(1);
    clock.tick(60000);
    leader.onAnswer(bad);
    expect(warn.callCount).to.equal(2);
    expect(String(warn.secondCall.args[0])).to.contain('+2 more');
}

async function dropLineIsBounded() {
    const { leader } = await startPair();
    const pad = ' '.repeat(1 << 20);
    leader.onAnswer({ epoch: '999' + pad, sig_pubkey: 'zz\nforged' + pad, challengeId: 'c' });
    leader.rounds.get(288).finalized = true;
    leader.onAnswer({ epoch: '288' + pad, sig_pubkey: 'C'.repeat(64) + pad, challengeId: 'c' });
    clock.tick(61000);
    leader.onAnswer({ epoch: [pad, pad], sig_pubkey: { k: pad } });
    const lines = warn.getCalls().map(c => String(c.args[0]));
    expect(reasonsOf()).to.deep.equal(['no-round', 'round-finalized', 'no-round']);
    expect(lines[0]).to.contain(' epoch=999 from=non-hex');
    expect(lines[1]).to.contain(' epoch=288 from=' + 'c'.repeat(16));
    expect(lines[2]).to.contain(' epoch=invalid from=non-hex');
    for (const line of lines) expect(line.length, line.slice(0, 80)).to.be.below(160);
}

function installHooks() {
    // proxyquire loads the whole hub module graph on the first call.
    before(function () { this.timeout(60000); loadModule(); });
    beforeEach(() => {
        loadModule();
        clock = sinon.useFakeTimers({ now: 1000, toFake: ['setTimeout', 'setInterval', 'Date'] });
        warn = sinon.stub(getLogger(), 'warn');
    });
    afterEach(() => { clock.restore(); sinon.restore(); delete process.env.FULLNODE_GENESIS_VERIFIERS; });
}

describe('FullNodeChallengeRound SIGN_REQ resend', function () {
    installHooks();
    it('a dropped SIGN_REQ is re-sent and the verdict completes', droppedSignReqResent);
    it('tick drives the resend through the real poll loop', tickDrivesResend);
    it('is bounded in count, in time and by the accept window', resendIsBounded);
    it('stops once quorum signatures are held or the round is finalized', resendStopsAtQuorumOrFinal);
    it('a resend is byte-identical and signs one canonical for the epoch (no equivocation)', resendIsByteIdentical);
});

describe('FullNodeChallengeRound gossip drop logging', function () {
    installHooks();
    it('every XNODE_ANSWER drop path logs its reason', everyAnswerDropLogsReason);
    it('every XNODE_SIGN_REQ drop path logs its reason', everySignReqDropLogsReason);
    it('a not-eligible node names that reason', notEligibleNamesReason);
    it('is rate limited per reason and reports what it swallowed', dropLogIsRateLimited);
    it('bounds the peer-supplied epoch and sender in the line', dropLineIsBounded);
});
