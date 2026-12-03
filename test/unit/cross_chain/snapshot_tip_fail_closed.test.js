'use strict';

// Copyright © 2025-2026 Dankest, LLC
// Based on XChain Platform by Dankest, LLC - https://dankest.llc
//
// SPDX-License-Identifier: AGPL-3.0-or-later

const { expect } = require('chai');
const callMethods = require('../../../src/cross_chain/call/validate.js');
const bridgeMethods = require('../../../src/cross_chain/bridge/validate.js');
const relayMethods = require('../../../src/attestation/relay/verify.js');

function callRow(){
    return {
        round_id: 'round', call_id: 'c'.repeat(64), phase: 'dispatch', snapshot_block: 1000,
        network: 'regtest', method: 'method', params_json: '{}',
        source_chain: 'BTC', source_action_index: 41, source_contract_index: 5,
        target_chain: 'DOGE', target_contract_index: 99, gas_limit: 50000,
        cross_hops: 1, effective_time: 1240
    };
}

async function callAccepts(tip){
    const context = Object.assign({}, callMethods, {
        roundId: () => 'round', nowSeconds: () => 1000,
        resolveSnapshotBlock: async () => tip,
        checkProposedAdmission: async () => true,
        validateDispatch: async () => true
    });
    return context.validateProposedMatch(callRow());
}

async function bridgeAccepts(tip){
    const context = Object.assign({}, bridgeMethods, {
        nowSeconds: () => 1000, resolveSnapshotBlock: async () => tip,
        gateActive: () => true, validateTransfer: async () => true
    });
    return context.validateProposedMatch({
        transfer_id: 'a'.repeat(64), network: 'regtest', src_chain: 'BTC', src_address: 'source',
        dest_chain: 'DOGE', dest_address: 'destination', tick: 'TOKEN', amount: '1',
        src_action_index: 41, decimals: 8, effective_time: 1240, snapshot_block: 1000
    });
}

async function relayAccepts(tip){
    const context = Object.assign({}, relayMethods, {
        network: 'regtest', roundId: () => 'round', resolveSnapshotBlock: async () => tip
    });
    return context.validateRowEnvelope({
        round_id: 'round', origin_chain: 'LTC', network: 'regtest', snapshot_block: 1000
    }, 'request', 'a'.repeat(64));
}

describe('follower snapshot bounds fail closed without an own tip', function () {
    for(const [rail, accepts] of [
        ['XCALL', callAccepts], ['bridge', bridgeAccepts], ['attestation relay', relayAccepts]
    ]){
        it(rail + ' refuses an otherwise valid row when its own tip is null', async function () {
            expect(await accepts(null)).to.equal(false);
        });

        it(rail + ' refuses an otherwise valid row when its own tip is nonnumeric', async function () {
            expect(await accepts('not-a-height')).to.equal(false);
        });

        it(rail + ' still accepts the row at a finite matching tip', async function () {
            expect(await accepts(1000)).to.equal(true);
        });
    }
});
