'use strict';

// Copyright © 2025-2026 Dankest, LLC
// Based on XChain Platform by Dankest, LLC - https://dankest.llc
//
// SPDX-License-Identifier: AGPL-3.0-or-later

const crypto = require('crypto');
const { expect } = require('chai');
const sinon = require('sinon');
const StateAnchorPublisher = require('../../../../../../src/anchor/publisher');
const canonicalForms = require('../../../../../../src/anchor/publisher/canonical_forms.js');
const { ANCHOR_ROOT_MAX_ROWS } = require('../../../../../../src/anchor/publisher/constants.js');
const { SNAPSHOT_BLOCK_TOLERANCE } = require('../../../../../../src/cross_chain/bridge/constants.js');
const { getLogger } = require('../../../../../../src/observability');
const { listMetaHash } = require('../../../../../../src/cross_chain/list/canonical.js');
const { DB_METHODS } = require('../../../../../helpers/mockHub.js');
const vectors = require('../../../../../fixtures/anchor_archive_vectors.json');
const { archiveCapabilityWants } = require('../../../../../../src/anchor/publisher/archive/capability_wants.js');
const { archiveWithinRowCaps } = require('../../../../../../src/anchor/publisher/archive/archive_row_caps.js');
const {
    ARCHIVE_MAX_CAPABILITY_HEIGHTS,
    archiveCapabilityHeightCount
} = require('../../../../../../src/anchor/publisher/archive/verify/unheld_height.js');

const TIP = 900000;
const WRAPPER_BLOCK = TIP - 10;
const HEX = n => n.toString(16).padStart(64, '0');

function match(over){
    return canonicalForms.serializeMatch(Object.assign({
        id: 3, match_id: 'd'.repeat(64), snapshot_block: 100, network: 'regtest',
        a_chain: 'BTC', a_action_index: 1, a_kind: 'swap', a_tick: 'AAA', a_amount: '1',
        a_filled_before: '0', a_ownership: 0, a_payout_addr: 'addrA', a_payout_legs: null,
        b_chain: 'DOGE', b_action_index: 2, b_kind: 'swap', b_tick: 'BBB', b_amount: '2',
        b_filled_before: '0', b_ownership: 0, b_payout_addr: 'addrB', b_payout_legs: null,
        effective_time: 150, finalizing_view: 0, validator_signatures: '[]', status: 'finalized'
    }, over));
}

function call(over){
    return canonicalForms.serializeCall(Object.assign({
        id: 4, call_id: 'e'.repeat(64), phase: 'dispatch', snapshot_block: 100, network: 'regtest',
        source_chain: 'BTC', source_action_index: 1, source_contract_index: 2,
        target_chain: 'DOGE', target_contract_index: 3, method: 'run', params_json: '{}',
        gas_limit: 1000, cross_hops: 0, effective_time: 160, finalizing_view: 0,
        result_status: null, return_payload_b64: null, validator_signatures: '[]', status: 'finalized'
    }, over));
}

function bridge(pub, over){
    return pub.serializeBridgeTransfer(Object.assign({
        id: 1, transfer_id: 'a'.repeat(64), snapshot_block: 100, network: 'regtest',
        src_chain: 'BTC', src_action_index: 7, src_address: 'source', dest_chain: 'DOGE',
        dest_address: 'destination', tick: 'XCP', decimals: 8, amount: '150000000',
        effective_time: 123, admit_block_btc: null, admit_block_ltc: null,
        admit_block_doge: null, finalizing_view: 0, validator_signatures: '[]', status: 'finalized'
    }, over));
}

function policyHash(allow, block){
    const part = (label, list) => [label, String(list.length)].concat(list);
    const text = part('ALLOW', allow).concat(part('BLOCK', block), ['SLEEP', '0']).join('|');
    return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

function policy(pub, over){
    return pub.serializePolicySnapshot(Object.assign({
        id: 2, snapshot_id: 'b'.repeat(64), snapshot_block: 100, network: 'regtest',
        origin_chain: 'BTC', tick: 'XCP', policy_seq: 3, origin_block: 95,
        policy_hash: policyHash(['addr1'], ['addr9']), allow_list: JSON.stringify(['addr1']),
        block_list: JSON.stringify(['addr9']), sleeping: 0, effective_time: 140,
        admit_block_btc: null, admit_block_ltc: null, admit_block_doge: null,
        finalizing_view: 0, validator_signatures: '[]', status: 'finalized'
    }, over));
}

function list(pub, over){
    return pub.serializeListSnapshot(Object.assign({
        id: 1, snapshot_id: 'c0e9a6b57adfc25378343388363aad10498fd201a36cd32dddb1ee35da265f21',
        snapshot_block: 160000, network: 'regtest', home_chain: 'DOGE', home_list_index: 880001,
        list_type: 2, seq: 1, kind: 'full', origin_block: 68000000,
        members_hash: 'ff0e5a860d907b646255b7ab798db5057319b71c20facd02b9856b9a956320cb',
        added: JSON.stringify(['bc1qmemberalpha', 'ltc1qmemberbeta']), removed: '[]',
        admit_block_btc: 160010, admit_block_ltc: 4905000, admit_block_doge: 68000010,
        finalizing_view: 0, validator_signatures: '[]', status: 'finalized',
        name: 'Alpha list', description: 'Members of alpha',
        meta_hash: listMetaHash('Alpha list', 'Members of alpha')
    }, over));
}

function checkpoint(pub, over){
    return pub.serializeStateCheckpoint(Object.assign(
        JSON.parse(JSON.stringify(vectors.C.inputs.checkpoints[0])), over));
}

// A follower that holds only the rows in `held`; every capability read is recorded.
function buildPub({ held = {}, tip = TIP } = {}){
    const ids = new Set(held.matches || []);
    const pub = new StateAnchorPublisher({
        db: {
            ...DB_METHODS,
            getCrossChainMatchByMatchId: async id => (ids.has(id) ? [held.rows.get(id)] : []),
            getCrossChainCallByCallIdAndPhase: async () => [],
            getBridgeTransferByTransferId: async () => [],
            getPolicySnapshotBySnapshotId: async () => [],
            getListSnapshotBySnapshotId: async () => [],
            getStateCheckpointByChainAndNetworkAndCheckpointSeq: async () => []
        },
        network: 'regtest', getIdentity: () => null,
        getPeerManager: () => ({ broadcast() {} }), p2pConfig: {}
    });
    if(tip !== undefined) pub.hub = { resolveBtcLatestBlock: async () => tip };
    const reads = [];
    pub.resolveCapabilitySet = async (capability, block) => { reads.push(capability + '|' + block); return []; };
    pub.quorumVerified = () => true;
    return { pub, reads };
}

function archive(over){
    return Object.assign({ network: 'regtest', matches: [] }, over);
}

function distinctMatches(count, firstBlock){
    return Array.from({ length: count }, (_, i) =>
        match({ match_id: HEX(i + 1), snapshot_block: firstBlock + i }));
}

function registerHostileTests(){
    it('reads no capability set for an unheld row far above this hub\'s tip', async () => {
        const { pub, reads } = buildPub();
        const height = TIP + 100000;
        const verdict = await pub.verifyArchiveRows(
            archive({ matches: [match({ snapshot_block: height })] }), WRAPPER_BLOCK, 'regtest');
        expect(verdict.ok).to.equal(false);
        expect(verdict.refused).to.deep.equal([]);
        expect(reads.filter(key => key.endsWith('|' + height))).to.deep.equal([]);
    });

    it('refuses the first height past own tip plus the co-sign and election windows', async () => {
        const { pub, reads } = buildPub();
        const height = TIP + SNAPSHOT_BLOCK_TOLERANCE + pub.electionToleranceBlocks + 1;
        const verdict = await pub.verifyArchiveRows(
            archive({ calls: [call({ snapshot_block: height })] }), WRAPPER_BLOCK, 'regtest');
        expect(verdict).to.deep.equal({ ok: false, refused: [] });
        expect(reads).to.deep.equal([]);
    });

    it('reads nothing when unheld rows name more distinct heights than the cap', async () => {
        const { pub, reads } = buildPub();
        const verdict = await pub.verifyArchiveRows(
            archive({ matches: distinctMatches(ANCHOR_ROOT_MAX_ROWS + 1, 1) }), WRAPPER_BLOCK, 'regtest');
        expect(verdict).to.deep.equal({ ok: false, refused: [] });
        expect(reads.length).to.equal(0);
    });

    it('counts heights across kinds that read the same capability', async () => {
        const { pub, reads } = buildPub();
        const half = Math.ceil((ANCHOR_ROOT_MAX_ROWS + 1) / 2);
        const calls = Array.from({ length: ANCHOR_ROOT_MAX_ROWS + 1 - half }, (_, i) =>
            call({ call_id: HEX(i + 1), snapshot_block: 1 + half + i }));
        const verdict = await pub.verifyArchiveRows(archive({
            matches: distinctMatches(half, 1), calls
        }), WRAPPER_BLOCK, 'regtest');
        expect(verdict).to.deep.equal({ ok: false, refused: [] });
        expect(reads.length).to.equal(0);
    });

    it('keeps the count cap when this hub has no tip', async () => {
        const { pub, reads } = buildPub({ tip: null });
        expect(await pub.verifyArchiveRows(
            archive({ matches: distinctMatches(ANCHOR_ROOT_MAX_ROWS + 1, 1) }), WRAPPER_BLOCK, 'regtest'))
            .to.deep.equal({ ok: false, refused: [] });
        expect(reads.length).to.equal(0);
    });
}

// The bridge, policy, list and checkpoint read sites, each above the ceiling.
function registerHostileKindTests(){
    for(const [kind, build] of [
        ['bridge_transfers', (pub, block) => bridge(pub, { snapshot_block: block })],
        ['policy_snapshots', (pub, block) => policy(pub, { snapshot_block: block })],
        ['list_snapshots', (pub, block) => list(pub, { snapshot_block: block })],
        ['state_checkpoints', (pub, block) => checkpoint(pub, { snapshot_block: block })]
    ]){
        it('reads no capability set for an unheld ' + kind + ' row far above this hub\'s tip', async () => {
            const { pub, reads } = buildPub();
            const height = TIP + 100000;
            const verdict = await pub.verifyArchiveRows(
                archive({ [kind]: [build(pub, height)] }), WRAPPER_BLOCK, 'regtest');
            expect(verdict).to.deep.equal({ ok: false, refused: [] });
            expect(reads.filter(key => key.endsWith('|' + height))).to.deep.equal([]);
        });
    }
}

function registerHonestTests(){
    it('accepts a late joiner archive of unheld rows at old past heights', async () => {
        const { pub, reads } = buildPub();
        const verdict = await pub.verifyArchiveRows(archive({
            matches: [match({ snapshot_block: 1 })],
            calls: [call({ snapshot_block: 2 })],
            bridge_transfers: [bridge(pub, { snapshot_block: 3 })],
            policy_snapshots: [policy(pub, { snapshot_block: 5 })],
            list_snapshots: [list(pub)],
            state_checkpoints: [checkpoint(pub, { snapshot_block: 4 })]
        }), WRAPPER_BLOCK, 'regtest');
        expect(verdict).to.deep.equal({ ok: true, refused: [] });
        for(const key of ['cross_chain|1', 'cross_chain|2', 'cross_chain|3', 'cross_chain|5',
            'cross_chain|160000', 'oracle_publish|4'])
            expect(reads, key).to.include(key);
    });

    it('accepts an unheld row stamped at the far edge of the co-sign window', async () => {
        const { pub } = buildPub();
        const height = TIP + SNAPSHOT_BLOCK_TOLERANCE + pub.electionToleranceBlocks;
        const verdict = await pub.verifyArchiveRows(
            archive({ matches: [match({ snapshot_block: height })] }), WRAPPER_BLOCK, 'regtest');
        expect(verdict).to.deep.equal({ ok: true, refused: [] });
    });

    it('accepts an archive whose rows name exactly the cap of distinct heights', async () => {
        const { pub, reads } = buildPub();
        const verdict = await pub.verifyArchiveRows(
            archive({ matches: distinctMatches(ANCHOR_ROOT_MAX_ROWS, 1) }), WRAPPER_BLOCK, 'regtest');
        expect(verdict).to.deep.equal({ ok: true, refused: [] });
        expect(new Set(reads).size).to.equal(ANCHOR_ROOT_MAX_ROWS + 1);
    });

    it('skips the tip bound when this hub has no tip, as no-BTC regtest stamps an override', async () => {
        const { pub } = buildPub({ tip: null });
        expect(await pub.verifyArchiveRows(
            archive({ matches: [match({ snapshot_block: TIP + 100000 })] }), WRAPPER_BLOCK, 'regtest'))
            .to.deep.equal({ ok: true, refused: [] });
    });
}

function registerLeaderTests(){
    it('lets the leader self-check pass its own held rows', async () => {
        const own = distinctMatches(3, TIP - 5);
        const rows = new Map(own.map(row => [row.match_id, row]));
        const { pub } = buildPub({ held: { matches: own.map(row => row.match_id), rows } });
        pub.db.setAnchorRowQuarantine = async () => {};
        pub.db.doQuery = async () => [];
        pub.db.pool = {};
        const built = { json: JSON.stringify(archive({ matches: own })) };
        const result = await pub.selfVerifiedArchive({
            network: 'regtest', cp: { snapshot_block: WRAPPER_BLOCK },
            rows: { matches: own, rewards: [] }, rewardRows: [], archive: built,
            rebuild: async () => { throw new Error('no rebuild expected'); }
        });
        expect(result.archive).to.equal(built);
    });
}

function registerCapabilityParityGateTests(){
    const rewards = count => Array.from({ length: count }, (_, block_index) => ({ block_index }));
    const prices = count => Array.from({ length: count }, (_, reference_block) => ({
        round_number: 1, reference_block
    }));

    it('preserves the legacy count below activation and enforces shared wants above it', async function () {
        const over = ARCHIVE_MAX_CAPABILITY_HEIGHTS + 1;
        expect(archiveWithinRowCaps(
            archive({ network: 'mainnet', rewards: rewards(over) }), getLogger(), () => true, 0, 'mainnet'))
            .to.equal(true);
        const { pub, reads } = buildPub();
        expect(await pub.verifyArchiveRows(archive({ rewards: rewards(over) }), 0, 'regtest'))
            .to.deep.equal({ ok: false, refused: [] });
        expect(reads).to.deep.equal([]);
        expect(archiveWithinRowCaps(
            archive({ rewards: rewards(ARCHIVE_MAX_CAPABILITY_HEIGHTS) }),
            getLogger(), () => true, 0, 'regtest')).to.equal(true);
    });

    it('counts only signature-proofed price heights from the shared wants list', function () {
        const rows = prices(ARCHIVE_MAX_CAPABILITY_HEIGHTS + 1);
        expect(archiveWithinRowCaps(
            archive({ price_snapshots: rows }), getLogger(), () => false, 0, 'regtest')).to.equal(true);
        expect(archiveWithinRowCaps(
            archive({ price_snapshots: rows }), getLogger(), () => true, 0, 'regtest')).to.equal(false);
    });

    it('counts a price row when its proof predicate throws and refuses malformed wants', function () {
        expect(archiveCapabilityHeightCount(
            archive({ price_snapshots: prices(1) }), () => { throw new Error('bad proof'); })).to.equal(1);
        expect(archiveWithinRowCaps(
            archive({ rewards: [null] }), getLogger(), () => true, 0, 'regtest')).to.equal(false);
    });

    it('matches every distinct capability and block required by the shared list', function () {
        const fixture = archive({
            matches: [{ snapshot_block: 1 }], calls: [{ snapshot_block: 2 }],
            bridge_transfers: [{ snapshot_block: 3 }], policy_snapshots: [{ snapshot_block: 4 }],
            list_snapshots: [{ snapshot_block: 5 }], state_checkpoints: [{ snapshot_block: 6 }],
            price_snapshots: [{ reference_block: 7 }], rewards: [{ block_index: 8 }]
        });
        const wants = archiveCapabilityWants(fixture, null, () => true);
        const expected = new Set(wants.map(want => want.capability + '|' + Number(want.block))).size;
        expect(archiveCapabilityHeightCount(fixture, () => true)).to.equal(expected);
    });
}

describe('archive verifier capability height bounds', () => {
    let quiet;

    beforeEach(() => {
        quiet = ['info', 'warn'].map(level => sinon.stub(getLogger(), level));
    });

    afterEach(() => {
        quiet.forEach(stub => stub.restore());
    });

    describe('hostile proposer', registerHostileTests);
    describe('hostile proposer, per read site', registerHostileKindTests);
    describe('honest producers', registerHonestTests);
    describe('leader self-check', registerLeaderTests);
    describe('capability parity activation', registerCapabilityParityGateTests);
});
