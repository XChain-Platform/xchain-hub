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

const { expect } = require('chai');

const CrossChainDexConsensus = require('../../../../src/cross_chain/dex_consensus');
const CrossChainDexEngine = require('../../../../src/cross_chain/dex_engine.js');
const ListShareEngine = require('../../../../src/cross_chain/list_share_engine.js');
const ValidatorIdentity = require('../../../../src/validators/identity');

const ADMIT = { BTC: 100, DOGE: 200, LTC: 300 };
let consensuses = [];

function identities() {
    return [0, 1, 2, 3].map(i => new ValidatorIdentity(String(60 + i).repeat(32).slice(0, 64)));
}

function quietPeerManager(pubkey) {
    return { validatorAddr: pubkey, on() {}, removeListener() {}, broadcast() {} };
}

function victimFor(proto, ids, opts) {
    const engine = {
        hub: { p2pConfig: {} },
        network: 'regtest',
        peerManager: quietPeerManager(ids[0].getPubkeyHex().toLowerCase()),
        identity: ids[0],
        capSnapshot: null,
        canonicalMatch: proto.canonicalMatch,
        signedFieldTypesOk: proto.signedFieldTypesOk,
        persistCapabilitySnapshot: async () => {},
        validateProposedMatch: async () => true
    };
    const consensus = new CrossChainDexConsensus(engine, opts);
    const finalized = [];
    consensus.on('match:finalized', ev => finalized.push(ev));
    consensuses.push(consensus);
    return { consensus, finalized };
}

async function syncOutcome(proto, opts, rid, honest, offered) {
    const ids = identities();
    const { consensus, finalized } = victimFor(proto, ids, opts);
    await consensus.start();
    const validators = ids.map(id => ({
        pubkey: id.getPubkeyHex().toLowerCase(), source: 'src:' + id.getPubkeyHex(), weight: '1', amount: '1'
    }));
    await consensus.propose(rid, { row: honest, snapshot: { validators, count: 4 } });
    const canonical = consensus.engine.canonicalMatch(honest, 0);
    expect(consensus.engine.canonicalMatch(offered, 0)).to.equal(canonical);
    await consensus.handleFinalSync({
        type: consensus.types.FINAL_SYNC,
        data: {
            matchId: rid,
            row: offered,
            view: 0,
            signatures: ids.slice(1).map(id => ({ pubkey: id.getPubkeyHex(), sig: id.sign(canonical) }))
        }
    });
    return finalized.length;
}

function dexRow(rid) {
    return {
        match_id: rid, snapshot_block: 100, network: 'regtest', effective_time: 1700000000,
        a_chain: 'LTC', a_action_index: 5, a_tick: 'TOKA', a_amount: '1000', a_ownership: 0,
        a_payout_addr: 'Lpay', a_kind: 'swap', b_chain: 'DOGE', b_action_index: 8, b_tick: 'TOKB',
        b_amount: '2000', b_ownership: 0, b_payout_addr: 'Dpay', b_kind: 'swap', admit_blocks: ADMIT
    };
}

function listRow(rid) {
    return {
        snapshot_id: rid, snapshot_block: 100, network: 'regtest', home_chain: 'BTC',
        home_list_index: 11, list_type: 1, seq: 1, kind: 'full', origin_block: 90,
        members_hash: '1'.repeat(64), meta_hash: null, admit_blocks: ADMIT
    };
}

const LIST_OPTS = {
    messageTypes: {
        PROPOSE: 'XLISTSHARE_SNAPSHOT_PROPOSE', PREPARE: 'XLISTSHARE_SNAPSHOT_PREPARE',
        COMMIT: 'XLISTSHARE_SNAPSHOT_COMMIT', VIEW_CHANGE: 'XLISTSHARE_SNAPSHOT_VIEW_CHANGE',
        NEW_VIEW: 'XLISTSHARE_SNAPSHOT_NEW_VIEW', FINAL_SYNC: 'XLISTSHARE_SNAPSHOT_FINAL_SYNC'
    },
    controlTags: { vc: 'XLISTSHAREVC', nv: 'XLISTSHARENV' },
    idField: 'snapshot_id'
};

describe('FINAL_SYNC signed field shape', function () {
    afterEach(async function () {
        for (const consensus of consensuses) await consensus.stop();
        consensuses = [];
    });

    it('adopts a scalar DEX row carrying a quorum proof', async function () {
        const rid = 'e1'.repeat(32);
        expect(await syncOutcome(CrossChainDexEngine.prototype, undefined, rid, dexRow(rid), dexRow(rid)))
            .to.equal(1);
    });

    it('refuses an array-wrapped DEX payout address under the same quorum proof', async function () {
        const rid = 'e2'.repeat(32);
        const offered = Object.assign(dexRow(rid), { a_payout_addr: ['Lpay'] });
        expect(await syncOutcome(CrossChainDexEngine.prototype, undefined, rid, dexRow(rid), offered))
            .to.equal(0);
    });

    it('refuses array-wrapped DEX integer fields under the same quorum proof', async function () {
        for (const [index, field] of ['a_action_index', 'b_ownership', 'a_filled_before'].entries()) {
            const rid = 'e' + (5 + index) + 'e'.repeat(62);
            const honest = Object.assign(dexRow(rid), { a_filled_before: 0 });
            const offered = Object.assign({}, honest, { [field]: [honest[field]] });
            expect(await syncOutcome(CrossChainDexEngine.prototype, undefined, rid, honest, offered), field)
                .to.equal(0);
        }
    });

    it('adopts a scalar list snapshot carrying a quorum proof', async function () {
        const rid = 'e3'.repeat(32);
        expect(await syncOutcome(ListShareEngine.prototype, LIST_OPTS, rid, listRow(rid), listRow(rid)))
            .to.equal(1);
    });

    it('refuses an array-wrapped list snapshot id under the same quorum proof', async function () {
        const rid = 'e4'.repeat(32);
        const offered = Object.assign(listRow(rid), { snapshot_id: [rid] });
        expect(await syncOutcome(ListShareEngine.prototype, LIST_OPTS, rid, listRow(rid), offered))
            .to.equal(0);
    });
});
