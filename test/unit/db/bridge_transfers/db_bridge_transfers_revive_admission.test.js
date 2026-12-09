/*********************************************************************
 *
 * Copyright © 2025-2026 Dankest, LLC
 * Based on XChain Platform by Dankest, LLC - https://dankest.llc
 *
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * This file is part of XChain Platform. Licensed under the GNU Affero
 * General Public License v3.0 or later; see LICENSE.md. A commercial
 * license (without AGPL source-disclosure terms) is available -
 * contact legal@dankest.llc.
 *
 ********************************************************************/

'use strict';

const assert = require('node:assert/strict');
const Database = require('../../../../src/db');
const BridgeEngine = require('../../../../src/cross_chain/bridge_engine');
const ValidatorIdentity = require('../../../../src/validators/identity');
const gates = require('../../../../src/consensus/gate_registry');

const KEY = 'db/bridge_transfers.BRIDGE_REVIVE_ADMISSION_ACTIVATION';
const LEGACY_SQL = "UPDATE bridge_transfers SET status = 'finalized', validator_signatures = ?, " +
    'finalizing_view = ?, effective_time = ?, snapshot_block = ?, push_generation = ?, ' +
    "btc_chain_id = ? WHERE transfer_id = ? AND status = 'retracted'";

function transferCanonical(row){
    return BridgeEngine.prototype.canonicalMatch.call(null, row, row.finalizing_view);
}

function transfer(network, snapshotBlock = 981500){
    return {
        transfer_id: 'b'.repeat(64), snapshot_block: snapshotBlock, network,
        src_chain: 'BTC', src_action_index: 123, src_address: 'source',
        dest_chain: 'DOGE', dest_address: 'destination', tick: 'TOKEN', decimals: 8,
        amount: '30.00000000', effective_time: 1800000000, finalizing_view: 2,
        push_generation: 4, btc_chain_id: 'f'.repeat(64),
        admit_block_btc: null, admit_block_ltc: null, admit_block_doge: 68024418
    };
}

function rowDb(row){
    const db = Object.create(Database.prototype);
    db.stored = { ...row };
    db.calls = [];
    db.doQuery = async function(sql, params){
        db.calls.push({ sql, params });
        if(sql.startsWith('INSERT IGNORE')) return { affectedRows: 0 };
        if(db.stored.status !== 'retracted' || params.at(-1) !== db.stored.transfer_id)
            return { affectedRows: 0 };
        const assignments = sql.split(' SET ')[1].split(' WHERE ')[0];
        let index = 0;
        for(const match of assignments.matchAll(/(\w+) = \?/g))
            db.stored[match[1]] = params[index++];
        assert.equal(index, params.length - 1);
        db.stored.status = 'finalized';
        return { affectedRows: 1 };
    };
    return db;
}

describe('bridge revive admission persistence', function(){
    for(const network of ['mainnet', 'regtest']){
        it(`stores every fresh admission column on ${network}`, async function(){
            const row = transfer(network);
            const db = rowDb({ ...row, status: 'retracted', admit_block_btc: 10,
                admit_block_ltc: 20, admit_block_doge: 68024131 });
            assert.equal(await db.insertBridgeTransfer(row), true);
            for(const column of Database.BRIDGE_TRANSFER_COLUMNS.filter(c => c.startsWith('admit_block_')))
                assert.equal(db.stored[column], row[column], column);
        });
    }

    it('preserves the signed transfer canonical and signature after revive', async function(){
        const row = transfer('mainnet');
        const identity = new ValidatorIdentity('11'.repeat(32));
        const signed = transferCanonical(row);
        assert.ok(signed.includes('|DOGE:68024418'));
        const signature = identity.sign(signed);
        row.validator_signatures = JSON.stringify([{ pubkey: identity.getPubkeyHex(), sig: signature }]);
        const db = rowDb({ ...row, status: 'retracted', admit_block_doge: 68024131 });
        assert.equal(ValidatorIdentity.verify(transferCanonical(db.stored), signature, identity.getPubkeyHex()), false);
        assert.equal(await db.insertBridgeTransfer(row), true);
        assert.equal(transferCanonical(db.stored), signed);
        assert.equal(ValidatorIdentity.verify(transferCanonical(db.stored), signature, identity.getPubkeyHex()), true);
    });

    it('stores every fresh admission column on testnet at its activation', async function(){
        const row = transfer('testnet', 166100);
        const db = rowDb({ ...row, status: 'retracted', admit_block_btc: 10,
            admit_block_ltc: 20, admit_block_doge: 68024131 });
        assert.equal(await db.insertBridgeTransfer(row), true);
        for(const column of Database.BRIDGE_TRANSFER_COLUMNS.filter(c => c.startsWith('admit_block_')))
            assert.equal(db.stored[column], row[column], column);
    });

    it('keeps testnet UPDATE SQL and parameters byte-identical below its activation', async function(){
        const row = transfer('testnet', 166099);
        row.validator_signatures = '[]';
        const db = rowDb({ ...row, status: 'retracted', admit_block_doge: 68024131 });
        assert.equal(await db.insertBridgeTransfer(row), true);
        assert.deepEqual(db.calls[1], {
            sql: LEGACY_SQL,
            params: [row.validator_signatures, row.finalizing_view, row.effective_time,
                row.snapshot_block, row.push_generation, row.btc_chain_id, row.transfer_id]
        });
        assert.equal(db.stored.admit_block_doge, 68024131);
    });

    it('leaves an already finalized admission map untouched', async function(){
        const row = transfer('mainnet');
        const db = rowDb({ ...row, status: 'finalized', admit_block_doge: 68024131 });
        assert.equal(await db.insertBridgeTransfer(row), false);
        assert.equal(db.stored.admit_block_doge, 68024131);
    });

});

describe('bridge revive admission registry row', function(){
    it('registers the network thresholds and activates at the snapshot boundary', function(){
        assert.deepEqual(gates.get(KEY), {
            mainnet: 981500,
            'BTC:testnet': 166100,
            'LTC:testnet': 5162100,
            'DOGE:testnet': 68162700,
            testnet: 9999999999,
            regtest: 0
        });
        assert.equal(gates.activeAt(KEY, 'mainnet', 'BTC', 0, null), false);
        assert.equal(gates.activeAt(KEY, 'mainnet', 'BTC', 981499, null), false);
        assert.equal(gates.activeAt(KEY, 'mainnet', 'BTC', 981500, null), true);
        assert.equal(gates.activeAt(KEY, 'testnet', 'BTC', 166099, null), false);
        assert.equal(gates.activeAt(KEY, 'testnet', 'BTC', 166100, null), true);
        assert.equal(gates.activeAt(KEY, 'testnet', null, 9999999998, null), false);
        assert.equal(gates.activeAt(KEY, 'testnet', null, 9999999999, null), true);
    });
});
