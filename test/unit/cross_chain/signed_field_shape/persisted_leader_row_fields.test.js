'use strict';

// Copyright © 2025-2026 Dankest, LLC
// SPDX-License-Identifier: AGPL-3.0-or-later

const { expect } = require('chai');

const call = require('../../../../src/cross_chain/call/validate.js');
const bridge = require('../../../../src/cross_chain/bridge/validate.js');
const dex = require('../../../../src/cross_chain/dex/validate.js');
const list = require('../../../../src/cross_chain/list/validate.js');

const CALL_WRITER_FIELDS = [
    'call_id', 'phase', 'snapshot_block', 'network', 'source_chain',
    'source_action_index', 'source_contract_index', 'target_chain',
    'target_contract_index', 'method', 'params_json', 'gas_limit', 'cross_hops',
    'effective_time', 'result_status', 'return_payload_b64', 'push_generation',
    'admit_block_btc', 'admit_block_ltc', 'admit_block_doge'
];
const TRANSFER_WRITER_FIELDS = [
    'transfer_id', 'snapshot_block', 'network', 'src_chain', 'src_action_index',
    'src_address', 'dest_chain', 'dest_address', 'tick', 'decimals', 'amount',
    'effective_time', 'push_generation',
    'admit_block_btc', 'admit_block_ltc', 'admit_block_doge'
];
const POLICY_WRITER_FIELDS = [
    'snapshot_id', 'snapshot_block', 'origin_chain', 'tick', 'policy_seq',
    'origin_block', 'policy_hash', 'allow_list', 'block_list', 'sleeping',
    'effective_time', 'network', 'push_generation',
    'admit_block_btc', 'admit_block_ltc', 'admit_block_doge'
];
const DEX_WRITER_FIELDS = [
    'match_id', 'snapshot_block', 'network',
    'a_chain', 'a_action_index', 'a_kind', 'a_tick', 'a_amount', 'a_filled_before',
    'a_ownership', 'a_payout_addr', 'a_payout_legs', 'a_push_generation',
    'b_chain', 'b_action_index', 'b_kind', 'b_tick', 'b_amount', 'b_filled_before',
    'b_ownership', 'b_payout_addr', 'b_payout_legs', 'b_push_generation',
    'effective_time', 'admit_block_btc', 'admit_block_ltc', 'admit_block_doge'
];
const LIST_WRITER_FIELDS = [
    'snapshot_id', 'snapshot_block', 'network', 'home_chain', 'home_list_index',
    'list_type', 'seq', 'kind', 'added', 'removed', 'members_hash', 'name',
    'description', 'meta_hash', 'origin_block',
    'admit_block_btc', 'admit_block_ltc', 'admit_block_doge'
];

function expectWrappedFieldsRefused(guard, row, fields) {
    expect(guard(row)).to.equal(true);
    const acceptedFields = [];
    for (const field of fields) {
        const wrapped = Object.assign({}, row, { [field]: [row[field]] });
        if (guard(wrapped)) acceptedFields.push(field);
    }
    expect(acceptedFields).to.deep.equal([]);
}

function callRow() {
    return {
        call_id: 'a'.repeat(64), round_id: 'round', phase: 'dispatch', network: 'regtest',
        source_chain: 'BTC', target_chain: 'DOGE', snapshot_block: 100,
        source_action_index: 1, source_contract_index: 2, target_contract_index: 3,
        method: 'method', params_json: '[]', gas_limit: 4, cross_hops: 0,
        effective_time: 5, push_generation: 0,
        admit_block_btc: 6, admit_block_ltc: null, admit_block_doge: 7
    };
}

function transferRow() {
    return {
        transfer_id: 'b'.repeat(64), snapshot_block: 100, network: 'regtest',
        src_chain: 'BTC', src_action_index: 1, src_address: 'source',
        dest_chain: 'DOGE', dest_address: 'destination', tick: 'TICK', decimals: 8,
        amount: '1', effective_time: 5, push_generation: 0,
        admit_block_btc: 6, admit_block_ltc: null, admit_block_doge: 7
    };
}

function policyRow() {
    return {
        snapshot_id: 'c'.repeat(64), snapshot_block: 100, network: 'regtest',
        origin_chain: 'DOGE', tick: 'TICK', policy_seq: 1, origin_block: 2,
        policy_hash: 'd'.repeat(64), allow_list: '[]', block_list: '[]', sleeping: 0,
        effective_time: 5, push_generation: 0,
        admit_block_btc: 6, admit_block_ltc: null, admit_block_doge: 7
    };
}

function dexRow() {
    return {
        match_id: 'e'.repeat(64), snapshot_block: 100, network: 'regtest',
        a_chain: 'BTC', a_action_index: 1, a_kind: 'swap', a_tick: null,
        a_amount: '1', a_filled_before: '0', a_ownership: 0, a_payout_addr: 'a',
        a_payout_legs: null, a_push_generation: 0,
        b_chain: 'DOGE', b_action_index: 2, b_kind: 'swap', b_tick: 'TICK',
        b_amount: '2', b_filled_before: '0', b_ownership: 0, b_payout_addr: 'b',
        b_payout_legs: null, b_push_generation: 0, effective_time: 5,
        admit_block_btc: 6, admit_block_ltc: null, admit_block_doge: 7
    };
}

function listRow() {
    return {
        snapshot_id: 'f'.repeat(64), snapshot_block: 100, network: 'regtest',
        home_chain: 'DOGE', home_list_index: 1, list_type: 1, seq: 1, kind: 'full',
        added: '["member"]', removed: '[]', members_hash: '0'.repeat(64),
        name: 'name', description: 'description', meta_hash: null, origin_block: 2,
        admit_block_btc: 6, admit_block_ltc: null, admit_block_doge: 7
    };
}

describe('persisted leader row scalar fields', function () {
    it('refuses object-valued call writer columns', function () {
        expectWrappedFieldsRefused(row => call.signedFieldTypesOk(row), callRow(), CALL_WRITER_FIELDS);
    });

    it('refuses object-valued bridge transfer writer columns', function () {
        expectWrappedFieldsRefused(row => bridge.signedFieldTypesOk(row),
            transferRow(), TRANSFER_WRITER_FIELDS);
    });

    it('refuses object-valued bridge policy writer columns', function () {
        expectWrappedFieldsRefused(row => bridge.signedFieldTypesOk(row),
            policyRow(), POLICY_WRITER_FIELDS);
    });

    it('refuses object-valued DEX writer columns', function () {
        expectWrappedFieldsRefused(row => dex.signedFieldTypesOk(row), dexRow(), DEX_WRITER_FIELDS);
    });

    it('refuses object-valued list writer columns', function () {
        const guard = row => list.signedFieldTypesOk.call({ network: 'regtest' }, row);
        expectWrappedFieldsRefused(guard, listRow(), LIST_WRITER_FIELDS);
    });
});
