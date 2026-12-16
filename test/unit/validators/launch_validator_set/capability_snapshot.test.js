'use strict';

// Copyright © 2025-2026 Dankest, LLC
// SPDX-License-Identifier: AGPL-3.0-or-later

const { expect } = require('chai');
const sinon = require('sinon');
const proxyquire = require('proxyquire');
const gateRegistry = require('../../../../src/consensus/gate_registry.js');
const launchSet = require('../../../../src/consensus/launch_validator_set.js');

const LISTED = gateRegistry.get(launchSet.PUBKEYS)[0];
const OUTSIDER = '02'.repeat(32);
const CASES = [
    { method: 'getSnapshot', rpc: 'getcapabilityvalidators', args: ['price', 980200], weighted: false },
    { method: 'getWeightSnapshot', rpc: 'getstakeweightsbycapability', args: ['price', 980200], weighted: true },
    { method: 'getActiveValidatorSnapshot', rpc: 'getactivevalidators', args: [980200], weighted: false },
    { method: 'getActiveWeightSnapshot', rpc: 'getactivestakeweights', args: [980200], weighted: true },
];

function fixture(network) {
    const axios = { post: sinon.stub().callsFake((url, body) => {
        const weighted = body.method === 'getstakeweightsbycapability' || body.method === 'getactivestakeweights';
        const validators = weighted ? [
            { pubkey: LISTED, source: 'seed-source', weight: '1' },
            { pubkey: OUTSIDER, source: 'outsider-source', weight: '999999999999' },
        ] : [
            { pubkey: LISTED, amount: '1' },
            { pubkey: OUTSIDER, amount: '999999999999' },
        ];
        return Promise.resolve({ data: { result: {
            capability: body.params.capability,
            block_index: body.params.block_index,
            count: validators.length,
            source_count: weighted ? validators.length : undefined,
            validators,
        } } });
    }) };
    const CapabilitySnapshot = proxyquire.noPreserveCache()(
        '../../../../src/validators/capability_snapshot.js', { axios });
    const snapshot = new CapabilitySnapshot({
        network,
        resolveBtcIndexerUrl: async () => 'http://indexer.local/rpc',
        btcIndexerHeaders: () => ({}),
    });
    snapshot.reorgBufferBlocks = 0;
    return snapshot;
}

describe('CapabilitySnapshot launch validator filtering', function () {
    afterEach(function () { sinon.restore(); });

    for (const testCase of CASES) {
        it('filters ' + testCase.rpc + ' before caching the mainnet snapshot', async function () {
            const snapshot = await fixture('mainnet')[testCase.method](...testCase.args);
            expect(snapshot.validators.map(row => row.pubkey)).to.deep.equal([LISTED]);
            expect(snapshot.count).to.equal(1);
            if (testCase.weighted) expect(snapshot.sourceCount).to.equal(1);
        });

        it('leaves ' + testCase.rpc + ' open on testnet', async function () {
            const snapshot = await fixture('testnet')[testCase.method](...testCase.args);
            expect(snapshot.validators).to.have.length(2);
            expect(snapshot.count).to.equal(2);
        });
    }
});
