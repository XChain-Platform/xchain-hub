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
// FINALIZED back-fill after an honest retry or failover re-proposes one batch_seq
// on a newer wrapper checkpoint. The follower must verify the landed head against
// the announcing proposer's newest signed wrapper and stamp the rows terminal, while
// the first-seen identity that the reward paths read stays exactly as it was.

const { expect } = require('chai');
const arMod = require('../../../../../src/consensus/gates/anchor_reward_gate.js');
const { CP_ROW, buildMesh, registerMeshHooks } = require('../../../../helpers/anchor_mesh.js');

const BODY_SHA256 = 'a'.repeat(64);
const SEQ = 5;
const TXID = 'ab'.repeat(32);
const CP_A = Object.assign({}, CP_ROW);
const CP_C = Object.assign({}, CP_ROW, {
    id: 2, block_index: 500, checkpoint_seq: 8, snapshot_block: 106, block_hash: 'c1'.repeat(32)
});
const CP_L = Object.assign({}, CP_ROW, {
    id: 3, chain: 'LTC', block_index: 900, checkpoint_seq: 50, snapshot_block: 104, block_hash: 'c2'.repeat(32)
});
const CRC_A = '0000000a';
const CRC_C = '0000000c';
const CRC_L = '0000000f';

// A follower with both wrapper rows, and the given proposers as the archive election set.
function mesh(proposerCount){
    const bus = buildMesh(proposerCount + 1, { btcBlock: 500 });
    const follower = bus.nodes[0];
    const proposers = bus.nodes.slice(1);
    follower.db.checkpoints.push(Object.assign({}, CP_C, { anchor_txid: null }));
    follower.db.checkpoints.push(Object.assign({}, CP_L, { anchor_txid: null }));
    follower.pub.getActiveOraclePublishPubkeys = async () => proposers.map(nd => nd.pubkey);
    return { bus, follower, proposers };
}

function signReq(proposer, follower, cp, crc){
    const canonical = follower.pub.archiveCanonical(cp, SEQ, 1, crc, 1, BODY_SHA256);
    return { data: {
        checkpoint: Object.assign({}, cp), election_block: 500, batch_seq: SEQ,
        match_count: 1, batch_crc32: crc, total_chunks: 1, body_sha256: BODY_SHA256,
        archive_b64: '', sig_pubkey: proposer.pubkey, sig: proposer.identity.sign(canonical)
    }};
}

function finalizedFrom(proposer, follower, cp){
    const d = {
        batch_seq: SEQ, txid: TXID, matches: [{ match_id: 'm1', status: 'finalized' }],
        calls: [], rewards: [], snapshot_block: cp.snapshot_block, sig_pubkey: proposer.pubkey
    };
    d.sig = proposer.identity.sign(follower.pub.finalizedCanonical(SEQ, TXID, 1));
    return { data: d };
}

// DOGE indexer answering only for the archive that actually landed (identity, txid, version).
function landedOracle(follower, landed){
    const probes = [];
    const at = p => Number(p.block_index) === landed.cp.block_index &&
        Number(p.checkpoint_seq) === landed.cp.checkpoint_seq;
    follower.pub.indexerCall = async (_coin, method, p) => {
        probes.push([method, Number(p.checkpoint_seq), p.version == null ? null : Number(p.version)]);
        const depth = landed.depth();
        if(method === 'getanchoraction'){
            if(!at(p) || String(p.txid) !== TXID || Number(p.version) !== landed.version)
                return { exists: false, checkpoint_anchored: false };
            return {
                exists: true, status: 'valid', version: landed.version, txid: TXID, confirmations: depth,
                block_hash: landed.cp.block_hash, ledger_hash: landed.cp.ledger_hash,
                actions_hash: landed.cp.actions_hash, contract_hash: landed.cp.contract_hash,
                state_root: landed.cp.state_root, block_merkle_root: landed.cp.block_merkle_root
            };
        }
        if(method === 'getarchiveanchor'){
            if(!at(p) || String(p.batch_crc32) !== landed.crc || Number(p.match_count) !== 1)
                return { exists: false };
            return {
                exists: true, status: 'valid', version: landed.version, txid: TXID,
                match_batch_seq: SEQ, match_count: 1, batch_crc32: landed.crc, total_chunks: 1,
                checkpoint_chain: landed.cp.chain, checkpoint_network: landed.cp.network,
                block_index: landed.cp.block_index, checkpoint_seq: landed.cp.checkpoint_seq,
                confirmations: depth, chunks_complete: true
            };
        }
        return null;
    };
    return probes;
}

function buried(follower, cp, crc, version){
    return { cp, crc, version: version || 1, depth: () => follower.pub.dogeConfirmations };
}

function m1(follower){
    return follower.db.matches.find(m => m.match_id === 'm1');
}

function expectStampedTerminal(follower){
    expect(m1(follower).archived_status, 'the landed rows are stamped terminal').to.equal('finalized');
    expect(Number(m1(follower).batch_seq)).to.equal(SEQ);
    expect(follower.pub._deferredFinalized.size, 'nothing is left deferred').to.equal(0);
}

describe('FINALIZED back-fill after a retry on a newer wrapper', function () {
    registerMeshHooks();
    registerRetrySelectionCases();
    registerRetryCompatibilityCases();
    registerFailoverCases();
    registerDrainCase();
    registerRewardIdentityCases();
});

function registerRetrySelectionCases(){
    it('stamps a same-proposer retry that landed on the newer wrapper', async function () {
        const { follower, proposers: [leader] } = mesh(1);
        await follower.pub.handleSignReq(signReq(leader, follower, CP_A, CRC_A));
        await follower.pub.handleSignReq(signReq(leader, follower, CP_C, CRC_C));
        landedOracle(follower, buried(follower, CP_C, CRC_C));

        await follower.pub.handleFinalized(finalizedFrom(leader, follower, CP_C));

        expectStampedTerminal(follower);
    });

    it('keeps the newer wrapper when the older SIGN_REQ arrives late', async function () {
        const { follower, proposers: [leader] } = mesh(1);
        await follower.pub.handleSignReq(signReq(leader, follower, CP_C, CRC_C));
        await follower.pub.handleSignReq(signReq(leader, follower, CP_A, CRC_A));
        landedOracle(follower, buried(follower, CP_C, CRC_C));

        await follower.pub.handleFinalized(finalizedFrom(leader, follower, CP_C));

        expectStampedTerminal(follower);
        expect(follower.rewards, 'the first-seen reward path still mirrors nothing').to.deep.equal([]);
    });

    it('ranks a BTC wrapper above a late non-BTC proposal the way the leader selects it', async function () {
        const { follower, proposers: [leader] } = mesh(1);
        await follower.pub.handleSignReq(signReq(leader, follower, CP_C, CRC_C));
        await follower.pub.handleSignReq(signReq(leader, follower, CP_L, CRC_L));
        landedOracle(follower, buried(follower, CP_C, CRC_C));

        await follower.pub.handleFinalized(finalizedFrom(leader, follower, CP_C));

        expectStampedTerminal(follower);
    });
}

function registerRetryCompatibilityCases(){
    it('stamps a retry whose later wrapper ranks lower after a reorg', async function () {
        const { follower, proposers: [leader] } = mesh(1);
        await follower.pub.handleSignReq(signReq(leader, follower, CP_C, CRC_C));
        await follower.pub.handleSignReq(signReq(leader, follower, CP_A, CRC_A));
        landedOracle(follower, buried(follower, CP_A, CRC_A));

        await follower.pub.handleFinalized(finalizedFrom(leader, follower, CP_A));

        expectStampedTerminal(follower);
    });

    it('still stamps a single-proposal round exactly as before', async function () {
        const { follower, proposers: [leader] } = mesh(1);
        await follower.pub.handleSignReq(signReq(leader, follower, CP_A, CRC_A));
        landedOracle(follower, buried(follower, CP_A, CRC_A));

        await follower.pub.handleFinalized(finalizedFrom(leader, follower, CP_A));

        expectStampedTerminal(follower);
    });

    it('probes a folded head on the newer wrapper and still refuses one it never co-signed', async function () {
        const { follower, proposers: [leader] } = mesh(1);
        await follower.pub.handleSignReq(signReq(leader, follower, CP_A, CRC_A));
        await follower.pub.handleSignReq(signReq(leader, follower, CP_C, CRC_C));
        const probes = landedOracle(follower, buried(follower, CP_C, CRC_C, 3));
        const d = finalizedFrom(leader, follower, CP_C).data;

        expect(await follower.pub.verifyFinalizedArchiveBackfill(d, leader.pubkey))
            .to.equal('rejected:unbound-fold');
        expect(probes.slice(0, 2)).to.deep.equal([
            ['getanchoraction', 8, 1], ['getanchoraction', 8, 3]
        ]);
    });
}

function registerFailoverCases(){
    it('stamps a failover proposer whose round landed on the newer wrapper', async function () {
        const { follower, proposers: [rank0, rank1] } = mesh(2);
        await follower.pub.handleSignReq(signReq(rank0, follower, CP_A, CRC_A));
        await follower.pub.handleSignReq(signReq(rank1, follower, CP_C, CRC_C));
        expect(follower.pub.isObservedArchiveLeader(SEQ, rank1.pubkey)).to.equal(true);
        landedOracle(follower, buried(follower, CP_C, CRC_C));

        await follower.pub.handleFinalized(finalizedFrom(rank1, follower, CP_C));

        expectStampedTerminal(follower);
    });

    it('stamps the first proposer whose older round landed after a failover proposal', async function () {
        const { follower, proposers: [rank0, rank1] } = mesh(2);
        await follower.pub.handleSignReq(signReq(rank0, follower, CP_A, CRC_A));
        await follower.pub.handleSignReq(signReq(rank1, follower, CP_C, CRC_C));
        landedOracle(follower, buried(follower, CP_A, CRC_A));

        await follower.pub.handleFinalized(finalizedFrom(rank0, follower, CP_A));

        expectStampedTerminal(follower);
    });
}

function registerDrainCase(){
    it('stamps a deferred retry on the drain pass once its head is buried', async function () {
        const { follower, proposers: [leader] } = mesh(1);
        await follower.pub.handleSignReq(signReq(leader, follower, CP_A, CRC_A));
        await follower.pub.handleSignReq(signReq(leader, follower, CP_C, CRC_C));
        let depth = 0;
        landedOracle(follower, { cp: CP_C, crc: CRC_C, version: 1, depth: () => depth });

        await follower.pub.handleFinalized(finalizedFrom(leader, follower, CP_C));
        expect(m1(follower).archived_status, 'a shallow head stages the sentinel').to.equal('__partial__');
        expect(follower.pub._deferredFinalized.size).to.equal(1);

        depth = follower.pub.dogeConfirmations;
        await follower.pub.runFinalizedDrain();

        expectStampedTerminal(follower);
    });
}

function registerRewardIdentityCases(){
    it('leaves the first-seen batch identity and the reward mirror unchanged below the flag day', async function () {
        const { follower, proposers: [leader] } = mesh(1);
        await follower.pub.handleSignReq(signReq(leader, follower, CP_A, CRC_A));
        await follower.pub.handleSignReq(signReq(leader, follower, CP_C, CRC_C));
        landedOracle(follower, buried(follower, CP_C, CRC_C));

        await follower.pub.handleFinalized(finalizedFrom(leader, follower, CP_C));

        expectStampedTerminal(follower);
        expect(follower.pub.observedArchiveCheckpoint(SEQ).checkpoint_seq,
            'the reward and attestation identity stays first-seen').to.equal(CP_A.checkpoint_seq);
        expect(follower.rewards, 'no archive reward is mirrored for the retry').to.deep.equal([]);
    });

    it('mirrors the archive reward below the flag day for a single-proposal round', async function () {
        const { follower, proposers: [leader] } = mesh(1);
        await follower.pub.handleSignReq(signReq(leader, follower, CP_C, CRC_C));
        landedOracle(follower, buried(follower, CP_C, CRC_C));

        await follower.pub.handleFinalized(finalizedFrom(leader, follower, CP_C));

        expectStampedTerminal(follower);
        expect(follower.rewards.map(r => [r.type, r.round, r.pubkey]))
            .to.deep.equal([['anchor_archive', SEQ, leader.pubkey]]);
    });

    it('mirrors no archive reward for the retry at or above the flag day', async function () {
        const { follower, proposers: [leader] } = mesh(1);
        arMod.ARCHIVE_REWARD_ACTIVATION.regtest = 0;
        await follower.pub.handleSignReq(signReq(leader, follower, CP_A, CRC_A));
        await follower.pub.handleSignReq(signReq(leader, follower, CP_C, CRC_C));
        landedOracle(follower, buried(follower, CP_C, CRC_C));

        await follower.pub.handleFinalized(finalizedFrom(leader, follower, CP_C));

        expectStampedTerminal(follower);
        expect(follower.rewards).to.deep.equal([]);
    });
}
