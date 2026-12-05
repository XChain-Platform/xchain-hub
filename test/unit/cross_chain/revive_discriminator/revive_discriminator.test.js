'use strict';

// Copyright © 2025-2026 Dankest, LLC
// Based on XChain Platform by Dankest, LLC - https://dankest.llc
//
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// This file is part of XChain Platform. Licensed under the GNU Affero
// General Public License v3.0 or later; see LICENSE.md. A commercial
// license (without AGPL source-disclosure terms) is available -
// contact legal@dankest.llc.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const HUB_ROOT = path.resolve(__dirname, '../../../..');
const INDEXER_ROOT = process.env.XCHAIN_INDEXER_DIR ||
    path.resolve(HUB_ROOT, '..', 'xchain-indexer');
const KEY = 'revive_discriminator_activation.REVIVE_DISCRIMINATOR_ACTIVATION';
const RELEASE_ROW = {
    mainnet: 0,
    'BTC:testnet': 165210,
    'LTC:testnet': 5133800,
    'DOGE:testnet': 68146200,
    testnet: 165210,
    regtest: 0,
};

function sibling(relative){
    const file = path.join(INDEXER_ROOT, relative);
    if(!fs.existsSync(file)){
        if(process.env.XCHAIN_REQUIRE_SIBLINGS === '1')
            throw new Error('required indexer sibling file is missing: ' + file);
        return null;
    }
    return file;
}

function action(){
    return { config: {}, decoderDb: null, indexerDb: null, util: null, mapper: null };
}

function rows(){
    return {
        dex: {
            match_id: 'a'.repeat(64), snapshot_block: 100, network: 'regtest',
            a_chain: 'BTC', a_action_index: 1, a_tick: 'A', a_amount: '1',
            a_ownership: 0, a_payout_addr: 'a', a_push_generation: 5,
            b_chain: 'DOGE', b_action_index: 2, b_tick: 'B', b_amount: '2',
            b_ownership: 0, b_payout_addr: 'b', b_push_generation: 4,
            effective_time: 10, finalizing_view: 0,
        },
        bridge: {
            transfer_id: 'b'.repeat(64), snapshot_block: 100, network: 'regtest',
            tick: 'XCHAIN', decimals: 8, src_chain: 'BTC', src_action_index: 1,
            src_address: 'a', dest_chain: 'DOGE', dest_address: 'b', amount: '1',
            effective_time: 10, push_generation: 5, finalizing_view: 0,
        },
        dispatch: {
            phase: 'dispatch', call_id: 'c'.repeat(64), snapshot_block: 100,
            network: 'regtest', source_chain: 'BTC', source_action_index: 1,
            source_contract_index: 2, target_chain: 'DOGE', target_contract_index: 3,
            method: 'm', params_json: '[]', gas_limit: 100, cross_hops: 0,
            effective_time: 10, push_generation: 5, finalizing_view: 0,
        },
        result: {
            phase: 'result', call_id: 'c'.repeat(64), snapshot_block: 100,
            network: 'regtest', target_chain: 'DOGE', result_status: 'ok',
            return_payload_b64: '', effective_time: 20, push_generation: 5,
            finalizing_view: 0,
        },
    };
}

function canonicals(row){
    const HubDex = require(path.join(HUB_ROOT, 'src/cross_chain/dex_engine.js'));
    const HubBridge = require(path.join(HUB_ROOT, 'src/cross_chain/bridge_engine.js'));
    const HubCall = require(path.join(HUB_ROOT, 'src/cross_chain/call_engine.js'));
    const HubArchive = require(path.join(HUB_ROOT, 'src/anchor/publisher/archive/rows.js'));
    const IndexDex = require(sibling('src/actions/cross_settle/index.js'));
    const IndexBridge = require(sibling('src/consensus/bridge_settle.js'));
    const IndexDispatch = require(sibling('src/actions/xexec/index.js'));
    const IndexResult = require(sibling('src/actions/xcall/index.js'));
    const hubCall = Object.create(HubCall.prototype);
    return [
        [HubDex.prototype.canonicalMatch(row.dex, 0), new IndexDex(action()).canonical(row.dex),
            HubArchive.matchCanonical(row.dex)],
        [HubBridge.prototype.canonicalMatch(row.bridge, 0), IndexBridge.transferCanonical(row.bridge)],
        [hubCall.canonicalMatch(row.dispatch, 0), new IndexDispatch(action()).canonical(row.dispatch),
            HubArchive.callCanonical(row.dispatch)],
        [hubCall.canonicalMatch(row.result, 0), new IndexResult(action()).resultCanonical(row.result),
            HubArchive.callCanonical(row.result)],
    ];
}

function prefixes(row){
    return canonicals(row).map(copies => copies[0].slice(0, copies[0].indexOf('||')));
}

describe('cross-chain revive discriminator', function(){
    const indexerModule = sibling('src/consensus/cross_chain/revive_discriminator.js');
    before(function(){ if(!indexerModule) this.skip(); });

    it('keeps the hub and indexer discriminator implementation byte-identical', function(){
        const hubFile = path.join(HUB_ROOT, 'src/consensus/cross_chain/revive_discriminator.js');
        assert.equal(fs.readFileSync(hubFile, 'utf8'), fs.readFileSync(indexerModule, 'utf8'));
    });

    it('keeps both public-network gates unarmed and regtest armed from genesis', function(){
        const hubRegistry = require(path.join(HUB_ROOT, 'src/consensus/gate_registry.js'));
        const indexerRegistry = require(sibling('src/protocol_changes.js'));
        const hub = hubRegistry.get(KEY), indexer = indexerRegistry.get(KEY);
        assert.deepEqual(hub, indexer);
        assert.deepEqual(hub, RELEASE_ROW);
    });

    it('preserves unarmed round ids and changes each armed generation', function(){
        const revive = require(path.join(HUB_ROOT,
            'src/consensus/cross_chain/revive_discriminator.js'));
        const before = { transfer_id: 'id', snapshot_block: 165209, network: 'testnet', push_generation: 5 };
        const after = { transfer_id: 'id', snapshot_block: 165209, network: 'testnet', push_generation: 6 };
        assert.equal(revive.bridgeRoundId(before), revive.bridgeRoundId(after));
        before.network = 'regtest';
        after.network = 'regtest';
        assert.notEqual(revive.bridgeRoundId(before), revive.bridgeRoundId(after));
        after.push_generation = '06'; assert.equal(revive.bridgeRoundId(after), 'id:REVIVE:6');
    });

    it('byte-matches DEX, bridge and both XCALL phase canonicals above the gate', function(){
        const row = rows();
        for(const copies of canonicals(row)) assert.ok(copies.every(copy => copy === copies[0]));
        for(const copies of canonicals(row)) assert.match(copies[0], /:REVIVE:|EQUIV\|XCALL\|/);
    });

    it('changes every armed EQUIV prefix when a row is revived', function(){
        const first = rows();
        const second = structuredClone(first);
        second.dex.a_push_generation++;
        second.bridge.push_generation++;
        second.dispatch.push_generation++;
        second.result.push_generation++;
        assert.deepEqual(prefixes(first).map((prefix, index) => prefix !== prefixes(second)[index]),
            [true, true, true, true]);
    });

    it('byte-matches legacy canonicals below the gate', function(){
        const row = rows();
        for(const value of Object.values(row)) {
            value.network = 'testnet';
            value.snapshot_block = 165209;
        }
        for(const copies of canonicals(row)) assert.ok(copies.every(copy => copy === copies[0]));
        assert.match(canonicals(row)[0][0], new RegExp('^EQUIV\\|XDEX\\|' + row.dex.match_id + '\\|0\\|\\|'));
        assert.match(canonicals(row)[1][0], new RegExp('^EQUIV\\|XBRIDGE\\|' + row.bridge.transfer_id + '\\|0\\|\\|'));
        for(const copies of canonicals(row)) assert.doesNotMatch(copies[0], /:REVIVE:/);
    });
});
