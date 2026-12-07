/*********************************************************************
 *
 * Copyright © 2025–2026 Dankest, LLC
 * Based on XChain Platform by Dankest, LLC – https://dankest.llc
 *
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * This file is part of XChain Platform. Licensed under the GNU Affero
 * General Public License v3.0 or later; see LICENSE.md. A commercial
 * license (without AGPL source-disclosure terms) is available -
 * contact legal@dankest.llc.
 *
 **********************************************************************/

'use strict';

const path = require('path');

const INDEXER_DIR = process.argv[2];
const SCENARIO = process.argv[3];
const REQUEST_BLOCK = 1000;
const PK_A = 'a'.repeat(64);
const PK_B = 'b'.repeat(64);
const PK_C = 'c'.repeat(64);
const ROWS = [
    { pubkey: PK_A, source: 'sa', weight: '5' },
    { pubkey: PK_B, source: 'sb', weight: '5' },
    { pubkey: PK_C, source: 'sc', weight: '5' }
];

async function main() {
    if (!INDEXER_DIR || !['filtered', 'raw', 'echo-mismatch'].includes(SCENARIO))
        throw new Error('usage: responsible_weight_sibling_parity.js INDEXER_DIR SCENARIO');

    const CapabilitySnapshot = require('../../src/validators/capability_snapshot.js');
    const capabilities = require(path.join(INDEXER_DIR, 'src/api/rpc/capabilities.js'));
    const { activeGatesAt } = require(path.join(INDEXER_DIR, 'src/consensus_rules_digest.js'));
    const needed = activeGatesAt(REQUEST_BLOCK, 'regtest');
    if (needed.length === 0) throw new Error('expected active regtest gates in armed child');

    const view = {
        getLatestBlockIndex: async () => 5000,
        isCapabilityConfigured: () => true,
        getStakeWeightsByCapability: async () => {
            const rows = ROWS.map(row => Object.assign({}, row));
            rows.truncated = true;
            return rows;
        },
        getRollcallGatesForFilter: async () => ({
            epoch_height: 960,
            close_block: 990,
            gates: new Map([[PK_A, []], [PK_B, needed.slice()]])
        })
    };
    const rpc = capabilities.buildCapabilitiesRpc({
        indexer: {
            config: { NETWORK: 'regtest' },
            indexerDb: { apiView: () => view }
        }
    });
    const requests = [];
    let indexerResult;
    const hub = {
        network: 'regtest',
        resolveBtcIndexerUrl: async () => '/rpc',
        btcIndexerHeaders: () => ({})
    };
    const snapshot = new CapabilitySnapshot(hub);
    snapshot.postSnapshotRequest = async (url, body) => {
        requests.push(body);
        indexerResult = await rpc[body.method](body.params);
        const response = Object.assign({}, indexerResult);
        if (SCENARIO === 'echo-mismatch') delete response.rules_filtered;
        return { data: { result: response } };
    };

    const responsible = SCENARIO !== 'raw';
    const result = await snapshot.getWeightSnapshot('attestation', REQUEST_BLOCK, false, responsible);
    process.stdout.write('RESPONSIBLE_WEIGHT_PARITY=' + JSON.stringify({
        hub: result,
        indexer: indexerResult,
        requests,
        activeGates: needed,
        failureReason: snapshot.monitor.lastFailure && snapshot.monitor.lastFailure.reason
    }) + '\n');
}

main().catch(error => {
    process.stderr.write(error.stack + '\n');
    process.exitCode = 1;
});
