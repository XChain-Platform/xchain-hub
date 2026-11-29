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

// the failover ladder had no wake-up. flush() ran on ANCHOR_INTERVAL_MS
// (24h by default) plus the size triggers, and failover rank was evaluated ONLY
// inside flush, so the constant derivation's promise that "ranks 1-3 still get a
// slot inside one publishing cycle" was reachable only by phase luck: a dead rank 0
// stranded v0/archive work until unrelated batch traffic or the next daily tick,
// while the archive-round timeout logged "retrying next flush" and waited a day.
//
// The wake re-runs flush on a short cadence in FAILOVER-ONLY mode. The mode is the
// load-bearing half: rank 0 is always unlocked, so an unscoped periodic flush would
// replace a healthy leader's publishing cadence with the wake's and re-anchor a
// fresh checkpoint (and archive whatever few rows are pending) every wake, all of
// it real DOGE. These tests pin both halves - the backup wakes, the leader does not.

const { expect }           = require('chai');
const acorn                = require('acorn');
const crypto               = require('crypto');
const fs                   = require('fs');
const StateAnchorPublisher = require('../../../../../src/anchor/publisher');
const ValidatorIdentity    = require('../../../../../src/validators/identity');
const { DB_METHODS } = require('../../../../helpers/mockHub.js');

const BLOCK  = 100;
const CP_ROW = {
    id: 1, chain: 'BTC', network: 'regtest', block_index: 500, block_hash: 'c0'.repeat(32),
    ledger_hash: 'a1'.repeat(32), actions_hash: 'b2'.repeat(32), contract_hash: 'c3'.repeat(32),
    checkpoint_seq: BLOCK, snapshot_block: BLOCK, state_root: null, block_merkle_root: null
};
const MATCH_ROW = {
    id: 1, match_id: 'm'.repeat(64), snapshot_block: BLOCK, network: 'regtest',
    a_chain: 'BTC', a_action_index: 1, a_kind: 'swap', a_tick: 'AAA', a_amount: '1',
    a_filled_before: '0', a_ownership: 0, a_payout_addr: 'addrA',
    b_chain: 'DOGE', b_action_index: 2, b_kind: 'swap', b_tick: 'BBB', b_amount: '2',
    b_filled_before: '0', b_ownership: 0, b_payout_addr: 'addrB',
    effective_time: 10, finalizing_view: 0, validator_signatures: '[]', status: 'settled'
};
const BATCH_SEQ = 7;

const ENV_KEYS = ['ANCHOR_RANK_WAKE_MS', 'ANCHOR_ELECTION_TOLERANCE_BLOCKS', 'ANCHOR_INTERVAL_MS',
    'ANCHOR_ROUND_TIMEOUT_MS'];

function buildPub() {
    let identity = new ValidatorIdentity('11'.repeat(32));
    let hub = {
        db: { ...DB_METHODS,
            async doQuery(sql) {
                if (sql.indexOf('FROM cross_chain_matches WHERE network = ? AND (batch_seq IS NULL') !== -1) return [MATCH_ROW];
                if (sql.indexOf('FROM state_checkpoints') !== -1) return [CP_ROW];
                return [];
            }
        },
        network: 'regtest',
        capabilitySnapshot: null,
        capabilityRegistry: null,
        getIdentity:    () => identity,
        getPeerManager: () => ({ broadcast() {}, on() {}, removeListener() {} }),
        p2pConfig: {},
        rewardTracker: {
            anchorReward: '10.00000000',
            resolveSourceByPubkey: async (pk) => 'src_' + String(pk).toLowerCase().substring(0, 12)
        },
        resolveBtcLatestBlock: async () => BLOCK
    };
    return { pub: new StateAnchorPublisher(hub), me: identity.getPubkeyHex().toLowerCase() };
}

// An archive round with one pending match, a two-member ELECTION set (so a rank
// ladder exists) and a single-member SIGNING set (so a permitted round self-signs
// and reports 'published' without a peer quorum). `wantLeader` picks the peer that
// puts this hub at rank 0 or rank 1 in the real hash order, rather than stubbing
// hashOrder and pinning nothing.
function archiveRound(wantLeader) {
    let { pub, me } = buildPub();
    let key = pub.archiveElectionKey(pub.cpFromRow(CP_ROW), BATCH_SEQ);
    let peer = null;
    for (let i = 0; i < 256 && peer === null; i++) {
        let candidate = String(20 + (i % 80)).repeat(32).slice(0, 64);
        if (candidate === me) continue;
        let order = StateAnchorPublisher.hashOrder(key, [me, candidate]);
        if ((order[0] === me) === !!wantLeader) peer = candidate;
    }
    expect(peer, 'a peer producing the requested rank must exist').to.not.equal(null);
    let published = [];
    pub.getActiveOraclePublishPubkeys = async () => [me, peer];
    pub.getArchivePublishPubkeys = block => pub.getActiveOraclePublishPubkeys(block);   // regtest elects on archive_publish, equal to this set with no rolled epoch
    pub.resolveCapabilitySet          = async () => [{ pubkey: me, amount: '1', source: '' }];
    pub.getNextBatchSeq               = async () => BATCH_SEQ;
    pub.publishArchive                = async (round) => { published.push(round); };
    return { pub, me, peer, published };
}

let saved;

describe('StateAnchorPublisher: failover wake', function () {

    before(function () {
        saved = {};
        for (const k of ENV_KEYS) { saved[k] = process.env[k]; delete process.env[k]; }
    });
    after(function () {
        for (const k of ENV_KEYS) {
            if (saved[k] === undefined) delete process.env[k];
            else process.env[k] = saved[k];
        }
    });

    registerCommentCompressionTests();
    registerWakeCadenceTests();
    registerLeaderWakeTests();
    registerBackupWakeTests();
    registerRankZeroTests();
    registerWakeTimerTests();
});

function registerCommentCompressionTests() {

    describe('publisher option comments', function () {

        const bindingConstraints = [
            'Election tolerance is fleet-uniform off regtest; the other cadence values are operator knobs.\n' +
                'chunkMaxBytes must stay below the 8192-byte action ceiling and fall as quorum tails grow: 5+5 needs <= ~5860, 7+7 <= ~5080.\n' +
                'batchSize is only a latency trigger; maxBatch is the per-cycle SQL and DOGE-spend bound.',
            'Obey encoder 429 Retry-After values instead of using the transient retry delay.\n' +
                'Cap both each wait and the waits per broadcast, then defer the anchor to a later flush.',
            'Fleet-uniform positive tolerance ages the oldest pending cargo or first eligible checkpoint in BTC blocks.\n' +
                'Preserve round timeout + DOGE burial << tolerance << publish interval: below ~6 blocks risks duplicate spends; above ~144 blocks stalls a cycle.\n' +
                'Its peer-claim bound is anti-spam only; DB byte-match secures signing, and followers recompute unlocks from shared archive bodies.',
            'Backups need a wake because ranks are reevaluated only in flush().\n' +
                'Preserve round timeout << rank wake << ladder step so wakes neither interrupt leaders nor delay an unlocked backup by a full step.\n' +
                'Wake flushes must remain failover-only and skip led elections, preserving rank-0 interval and size cadence.',
            'Run one delayed normal flush after startup so frequent restarts cannot suppress leader work.\n' +
                'Anchored rows and the leading BUNDLE_DONE drain keep restarts idempotent; delay lets fail-closed signer, BTC tip, and DOGE balance settle.\n' +
                'Zero disables startup flush; invalid or negative values use the default.',
            'Anchors require confirmed inputs so a stuck parent cannot strand every later anchor through unconfirmed change.\n' +
                'The operator escape hatch supports mine-on-demand networks; package uplift remains a fallback where ancestor scoring exists.\n' +
                'Archive chunks are the sole designed exception because they intentionally descend from their head.',
            'A confirmed-input deferral makes the next rank wake run one normal flush, allowing led work to retry within one wake period.\n' +
                'Normal flushes clear the flag; only another deferral resets it, returning later wakes to failover-only mode.',
            "Watch only this hub's checkpoint, archive-head, and chunk broadcasts so stuck change cannot masquerade as healthy publishing.\n" +
                'The watchdog is in-memory and fail-soft; it must never rebroadcast or fee-bump.',
            'The default-on shared SpendGuard enforces count and $2000-capped USD window limits plus a runtime capability pause.\n' +
                'Its balance floor must mirror lowBalanceThreshold.',
            'Anchor every Nth checkpoint by ordinal, not raw snapshot seq, or shared factors with the interval can make eligibility constant.\n' +
                'Cadence inputs are fleet-uniform outside regtest because checkpoint_seq eligibility is consensus data; N=1 remains a no-op.\n' +
                'Late rounds can skip ordinal residues, so N>1 has no fixed maximum delay.'
        ];

        function implementationCommentBlocks(source) {
            const body = source.slice(source.indexOf('module.exports = {'));
            const blocks = body.match(/(?:^[ \t]*\/\/[^\n]*(?:\n|$))+/gm) || [];
            return blocks.map(block => block.trim().split('\n')
                .map(line => line.replace(/^\s*\/\/\s?/, '')).join('\n'));
        }

        function codeTokenFingerprint(source) {
            const hash = crypto.createHash('sha256');
            const tokenizer = acorn.tokenizer(source, { ecmaVersion: 'latest' });
            for (;;) {
                const token = tokenizer.getToken();
                if(token.type.label === 'eof') break;
                hash.update(token.type.label);
                hash.update('\0');
                hash.update(token.value === undefined ? '' : String(token.value));
                hash.update('\0');
            }
            return hash.digest('hex');
        }

        it('keeps implementation comment blocks to three lines or fewer', function () {
            const optionsPath = require.resolve('../../../../../src/anchor/publisher/options.js');
            const source = fs.readFileSync(optionsPath, 'utf8');
            const body = source.slice(source.indexOf('module.exports = {'));
            const overlongBlocks = body.match(/(?:^[ \t]*\/\/[^\n]*(?:\n|$)){4,}/gm) || [];
            expect(overlongBlocks.map(block => block.trim())).to.deep.equal([]);
        });

        it('retains every binding constraint and changes no JavaScript token', function () {
            const optionsPath = require.resolve('../../../../../src/anchor/publisher/options.js');
            const source = fs.readFileSync(optionsPath, 'utf8');
            expect(implementationCommentBlocks(source)).to.include.members(bindingConstraints);
            expect(codeTokenFingerprint(source)).to.equal(
                '99619decb223bf7fac3900c68252de073c0037372a7e44992a8337fad167096c'
            );
        });
    });
}

function registerWakeCadenceTests() {

    describe('the wake cadence sits inside the ladder ordering', function () {

        it('is far below one ladder step and far above a leader publish attempt', function () {
            const { pub } = buildPub();
            const BTC_BLOCK_MS = 10 * 60 * 1000;
            const toleranceMs  = pub.electionToleranceBlocks * BTC_BLOCK_MS;
            expect(pub.rankWakeMs).to.equal(900000);
            // Left bound: a wake never fires inside the leader's own round attempt.
            expect(pub.rankWakeMs).to.be.above(pub.roundTimeoutMs);
            // Right bound: the wake costs a small fraction of a ladder step in
            // latency, so a rank that unlocks is noticed inside the same step.
            expect(pub.rankWakeMs * 4).to.be.below(toleranceMs);
            // And it remains far below the interval it exists to cover for.
            expect(pub.rankWakeMs).to.be.below(pub.intervalMs);
        });

        it('is operator-tunable', function () {
            process.env.ANCHOR_RANK_WAKE_MS = '60000';
            try {
                expect(buildPub().pub.rankWakeMs).to.equal(60000);
            } finally {
                delete process.env.ANCHOR_RANK_WAKE_MS;
            }
        });
    });
}

function registerLeaderWakeTests() {

    describe('failover-only mode leaves the leader alone', function () {

        it('a normal flush still lets the rank-0 leader publish its archive', async function () {
            let { pub, published } = archiveRound(true);
            expect(await pub.startArchiveRound(null, BLOCK)).to.equal('published');
            expect(published.length).to.equal(1);
        });

        it('a WAKE flush does not: the leader keeps its interval and size triggers', async function () {
            let { pub, published } = archiveRound(true);
            expect(await pub.startArchiveRound(null, BLOCK, true)).to.equal('none');
            expect(published.length, 'no extra DOGE archive on the wake cadence').to.equal(0);
        });
    });
}

function registerBackupWakeTests() {

    describe('failover-only mode is what wakes a backup', function () {

        it('a backup whose rank has NOT unlocked still stands down', async function () {
            let { pub, published } = archiveRound(false);
            // since = electionBlock - snapshot_block = 0 blocks, so rank 1 is locked.
            expect(await pub.startArchiveRound(null, BLOCK, true)).to.equal('none');
            expect(published.length).to.equal(0);
        });

        it('a backup whose rank HAS unlocked publishes the stranded batch', async function () {
            let { pub, published } = archiveRound(false);
            let unlocked = BLOCK + pub.electionToleranceBlocks;   // one ladder step past the anchor point
            expect(await pub.startArchiveRound(null, unlocked, true)).to.equal('published');
            expect(published.length, 'the dead leader no longer strands the batch for a cycle').to.equal(1);
        });

        it('and would have waited for the next interval tick without the wake', async function () {
            // The control: the same unlocked backup is only ever asked at all
            // because something re-ran flush. Rank is evaluated nowhere else.
            let { pub, me, peer } = archiveRound(false);
            let key   = pub.archiveElectionKey(pub.cpFromRow(CP_ROW), BATCH_SEQ);
            let order = StateAnchorPublisher.hashOrder(key, [me, peer]);
            expect(order.indexOf(me), 'this hub is the backup').to.equal(1);
            expect(pub.rankUnlocked(order, me, 0), 'locked at the anchor point').to.equal(false);
            expect(pub.rankUnlocked(order, me, pub.electionToleranceBlocks), 'unlocked one step later').to.equal(true);
        });
    });
}

function registerRankZeroTests() {

    describe('isRankZero', function () {

        it('is true only for the hub that leads the order', function () {
            let { pub, me } = buildPub();
            expect(pub.isRankZero([me, 'aa'.repeat(32)])).to.equal(true);
            expect(pub.isRankZero(['aa'.repeat(32), me])).to.equal(false);
            expect(pub.isRankZero([])).to.equal(false);
            expect(pub.isRankZero(null)).to.equal(false);
        });
    });
}

function registerWakeTimerTests() {

    describe('timer lifecycle', function () {

        it('start() arms the wake and stop() releases it', async function () {
            let { pub } = buildPub();
            pub.dogeAddress = 'Dpub1';
            pub.spendGuard.persistTo = () => {};   // no on-disk spend state from a unit test
            await pub.start();
            expect(pub._rankWakeTimer, 'wake armed').to.not.equal(null);
            await pub.stop();
            expect(pub._rankWakeTimer, 'wake released').to.equal(null);
        });
    });
}
