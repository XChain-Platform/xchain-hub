'use strict';

// Copyright © 2025–2026 Dankest, LLC
// SPDX-License-Identifier: AGPL-3.0-or-later

const { expect } = require('chai');
const proxyquire = require('proxyquire');
const { ConsensusInputMonitor } = require('../../../src/validators/consensus_input_monitor.js');

describe('chain tip public error redaction', function () {
    it('records a bounded driver code instead of the indexer address', async function () {
        const error = Object.assign(new Error('connect ECONNREFUSED 10.9.8.7:4321'),
            { code: 'ECONNREFUSED' });
        const axios = { post: async () => { throw error; } };
        const ChainTips = proxyquire('../../../src/hub/chain_tips.js', {
            './indexer_http.js': { axiosFor: () => axios }
        });
        const monitor = new ConsensusInputMonitor({ log: () => {} });
        const hub = Object.assign(new ChainTips(), {
            db: { getChainTip: async () => null },
            capabilitySnapshot: { monitor },
            resolveBtcNetwork: async () => 'mainnet',
            resolveBtcIndexerUrl: async () => 'http://10.9.8.7:4321',
            btcDirectTipAcceptable: () => true
        });
        expect(await hub.resolveBtcLatestBlock()).to.equal(null);
        const detail = monitor.snapshot().last_failure.detail;
        expect(detail).to.equal('getlatestblock: ECONNREFUSED');
        expect(detail).to.not.contain('10.9.8.7');
    });

    it('keeps a capability read transport message out of the public snapshot only', async function () {
        const error = new Error('connect ECONNREFUSED 10.9.8.7:4321');
        const lines = [];
        const CapabilitySnapshot = proxyquire('../../../src/validators/capability_snapshot', {
            axios: { post: async () => { throw error; } },
            '../observability': { getLogger: () => ({ debug() {}, info() {}, warn() {},
                error: line => lines.push(line) }), '@global': true }
        });
        const snap = new CapabilitySnapshot({ capabilityRegistry: null, btcIndexerHeaders: () => ({}),
            resolveBtcIndexerUrl: async () => 'http://10.9.8.7:4321/rpc' });
        expect(await snap.getSnapshot('attestation', 106)).to.equal(null);
        const detail = snap.monitor.snapshot().last_failure.detail;
        expect(detail).to.contain('UNKNOWN');
        expect(detail).to.not.contain('10.9.8.7');
        expect(lines.join('\n')).to.contain('10.9.8.7:4321');
    });
});
