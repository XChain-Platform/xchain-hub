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

const CrossChainBridgeEngine = require('../../../../src/cross_chain/bridge_engine.js');

const NOW = 1700000000;

function engineWithLeg() {
    const engine = new CrossChainBridgeEngine({
        db: { getBridgeTransferIdForSource: async () => null },
        network: 'regtest',
        p2pConfig: { BTC_INDEXER_URL: 'http://btc', DOGE_INDEXER_URL: 'http://doge', LTC_INDEXER_URL: 'http://ltc' },
        getPeerManager: () => null,
        getIdentity: () => null
    });
    engine.nowSeconds = () => NOW;
    engine.resolveSnapshotBlock = async () => 100;
    engine.indexerCall = async () => ({
        network: 'regtest', latest_block_index: 500, transfers: [{
            src_action_index: 41, block_index: 400, min_depth: 0, src_address: 'source-address',
            dest_chain: 'LTC', dest_address: 'destination-address', tick: 'XCHAIN',
            decimals: 8, amount: '1.00000000', push_generation: 0
        }]
    });
    return engine;
}

function transferRow(engine, overrides) {
    const row = {
        snapshot_block: 100, network: 'regtest', effective_time: NOW + 600,
        src_chain: 'DOGE', src_action_index: 41, src_address: 'source-address',
        dest_chain: 'LTC', dest_address: 'destination-address', tick: 'XCHAIN',
        decimals: 8, amount: '1.00000000', push_generation: 0
    };
    row.transfer_id = engine.deriveTransferId('regtest', 'DOGE', 41, 'LTC', 'destination-address');
    return Object.assign(row, overrides);
}

describe('CrossChainBridge follower signed field shape', function () {
    it('co-signs the honest scalar transfer read back from its own indexer', async function () {
        const engine = engineWithLeg();
        expect(await engine.validateProposedMatch(transferRow(engine))).to.equal(true);
    });

    it('refuses transfer fields wrapped in arrays that stringify to the signed bytes', async function () {
        const engine = engineWithLeg();
        for (const field of ['dest_address', 'src_address', 'tick', 'amount', 'network']) {
            const honest = transferRow(engine);
            const wrapped = Object.assign({}, honest, { [field]: [honest[field]] });
            expect(engine.canonicalMatch(wrapped, 0), field).to.equal(engine.canonicalMatch(honest, 0));
            expect(await engine.validateProposedMatch(wrapped), field).to.equal(false);
        }
    });
});
