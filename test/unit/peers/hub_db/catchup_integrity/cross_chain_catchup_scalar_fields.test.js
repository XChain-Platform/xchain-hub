'use strict';

// Copyright © 2025-2026 Dankest, LLC
// SPDX-License-Identifier: AGPL-3.0-or-later

const { expect } = require('chai');

const ValidatorIdentity = require('../../../../../src/validators/identity.js');
const CrossChainDexEngine = require('../../../../../src/cross_chain/dex_engine.js');
const CrossChainCallEngine = require('../../../../../src/cross_chain/call_engine.js');
const CrossChainBridgeEngine = require('../../../../../src/cross_chain/bridge_engine.js');
const { listSnapshotCanonical } = require('../../../../../src/cross_chain/list/canonical.js');
const registry = require('../../../../../src/peers/hub_db/catchup_verifiers.js');

const ENGINES = {
    cross_chain_matches: Object.create(CrossChainDexEngine.prototype),
    cross_chain_calls: Object.create(CrossChainCallEngine.prototype),
    bridge_transfers: Object.create(CrossChainBridgeEngine.prototype),
    policy_snapshots: Object.create(CrossChainBridgeEngine.prototype),
    list_snapshots: { canonicalMatch: listSnapshotCanonical }
};

const ROWS = {
    cross_chain_matches: {
        match_id: 'a'.repeat(64), a_chain: 'BTC', a_action_index: 7, a_tick: 'AAA',
        a_amount: '20', a_ownership: 0, a_payout_addr: 'a-address',
        b_chain: 'LTC', b_action_index: 8, b_tick: 'BBB', b_amount: '40',
        b_ownership: 0, b_payout_addr: 'b-address', effective_time: 1700000000
    },
    cross_chain_calls: {
        phase: 'dispatch', call_id: 'b'.repeat(64), source_chain: 'BTC', source_action_index: 9,
        source_contract_index: 3, target_chain: 'DOGE', target_contract_index: 4,
        method: 'settle', params_json: '["x"]', gas_limit: 50000, cross_hops: 1,
        effective_time: 1700000001
    },
    bridge_transfers: {
        transfer_id: 'c'.repeat(64), tick: 'TOKEN', decimals: 8, src_chain: 'BTC',
        src_action_index: 10, src_address: 'src-address', dest_chain: 'DOGE',
        dest_address: 'dest-address', amount: '5.00000000', effective_time: 1700000002
    },
    policy_snapshots: {
        snapshot_id: 'd'.repeat(64), origin_chain: 'BTC', tick: 'TOKEN', policy_seq: 2,
        origin_block: 900, policy_hash: 'e'.repeat(64), effective_time: 1700000003
    },
    list_snapshots: {
        snapshot_id: 'f'.repeat(64), home_chain: 'BTC', home_list_index: 11,
        list_type: 1, seq: 3, kind: 'delta', origin_block: 901,
        members_hash: '1'.repeat(64), meta_hash: '2'.repeat(64)
    }
};

const WRAPPED_FIELDS = {
    cross_chain_matches: 'a_payout_addr',
    cross_chain_calls: 'method',
    bridge_transfers: 'dest_address',
    policy_snapshots: 'policy_hash',
    list_snapshots: 'snapshot_id'
};

function signedSet() {
    const ids = [0, 1, 2, 3].map(i => new ValidatorIdentity(String(70 + i).repeat(32).slice(0, 64)));
    const validators = ids.map((id, index) => ({ pubkey: id.getPubkeyHex(), source: 's' + index, amount: '1' }));
    return { ids, context: { resolveCapabilityValidators: async () => validators } };
}

function finalizedRow(table, ids) {
    const row = Object.assign({
        status: 'finalized', snapshot_block: 1, network: 'regtest', finalizing_view: 2,
        admit_blocks: { BTC: 100, DOGE: 200, LTC: 300 }
    }, ROWS[table]);
    const canonical = ENGINES[table].canonicalMatch(row, row.finalizing_view);
    row.validator_signatures = JSON.stringify(ids.slice(0, 3).map(id => ({
        pubkey: id.getPubkeyHex(), sig: id.sign(canonical)
    })));
    return row;
}

describe('cross-chain catch-up canonical scalar fields', function () {
    for (const table of Object.keys(ROWS)) {
        it('refuses an array-wrapped ' + WRAPPED_FIELDS[table] + ' in a served ' + table + ' row', async function () {
            const { ids, context } = signedSet();
            const verify = registry.getCatchupVerifier(table);
            const honest = finalizedRow(table, ids);
            const field = WRAPPED_FIELDS[table];
            const wrapped = Object.assign({}, honest, { [field]: [honest[field]] });
            expect(ENGINES[table].canonicalMatch(wrapped, 2)).to.equal(ENGINES[table].canonicalMatch(honest, 2));
            expect(await verify(honest, context)).to.equal(true);
            expect(await verify(wrapped, context)).to.equal(false);
        });
    }

    it('refuses an array-wrapped status with a valid quorum proof', async function () {
        const { ids, context } = signedSet();
        const honest = finalizedRow('bridge_transfers', ids);
        const verify = registry.getCatchupVerifier('bridge_transfers');
        expect(await verify(Object.assign({}, honest, { status: ['finalized'] }), context)).to.equal(false);
    });
});
