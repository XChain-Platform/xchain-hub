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
const fs     = require('node:fs');
const path   = require('node:path');
const acorn  = require('acorn');

const registry = require('../../../../src/consensus/gate_registry.js');
const { siblingCheckout, skipOrFail } = require('../../../helpers/sibling_checkout.js');

const INDEXER_DIR = process.env.XCHAIN_INDEXER_DIR ||
    path.join(__dirname, '..', '..', '..', '..', '..', 'xchain-indexer');
const INDEXER_GATES_DIR = path.join(INDEXER_DIR, 'src', 'protocol_changes');

const ROWS = [
    {
        hub: 'db/bridge_transfers.BRIDGE_REVIVE_ADMISSION_ACTIVATION',
        indexer: 'bridge_revive_admission.BRIDGE_REVIVE_ADMISSION_ACTIVATION',
    },
    {
        hub: 'anchor/publisher/archive/content_binding/body_digest_gate.ARCHIVE_BODY_DIGEST_ACTIVATION',
        indexer: 'archive_body_digest_activation.ARCHIVE_BODY_DIGEST_ACTIVATION',
    },
    {
        hub: 'revive_discriminator_activation.REVIVE_DISCRIMINATOR_ACTIVATION',
        indexer: 'revive_discriminator_activation.REVIVE_DISCRIMINATOR_ACTIVATION',
    },
    {
        hub: 'anchor_archive_fold_term_activation.ANCHOR_ARCHIVE_FOLD_TERM_ACTIVATION',
        indexer: 'anchor_archive_fold_term_activation.ANCHOR_ARCHIVE_FOLD_TERM_ACTIVATION',
    },
];

function literalValue(node) {
    if (node.type === 'Literal') return node.value;
    if (node.type === 'Identifier' && node.name === 'UNARMED') return registry.UNARMED;
    if (node.type === 'Identifier' && node.name === 'UNPINNED') return registry.UNPINNED;
    if (node.type !== 'ObjectExpression') throw new Error('unsupported gate-table node ' + node.type);
    const value = {};
    for (const property of node.properties) {
        const key = property.key.type === 'Identifier' ? property.key.name : property.key.value;
        value[key] = literalValue(property.value);
    }
    return value;
}

function addGateCall(statement) {
    if (statement.type !== 'ExpressionStatement') return null;
    const call = statement.expression;
    if (call.type !== 'CallExpression' || call.callee.type !== 'Identifier') return null;
    return call.callee.name === 'addGate' ? call : null;
}

function readGateRows(dir, names) {
    const rows = new Map();
    const files = fs.readdirSync(dir).filter((name) => /^gates_\d+\.js$/.test(name)).sort();
    for (const file of files) {
        const source = fs.readFileSync(path.join(dir, file), 'utf8');
        const ast = acorn.parse(source, { ecmaVersion: 'latest', sourceType: 'script' });
        for (const statement of ast.body) {
            const call = addGateCall(statement);
            if (!call || call.arguments[0].type !== 'Literal') continue;
            const key = call.arguments[0].value;
            if (names.has(key)) rows.set(key, literalValue(call.arguments[2]));
        }
    }
    return rows;
}

function armingRank(value) {
    return value === registry.UNARMED ? Number.POSITIVE_INFINITY : value;
}

function compareRows(hubKey, indexerKey, hub, indexer) {
    if (!indexer) return [indexerKey + ': indexer row is missing for ' + hubKey];
    const mismatches = [];
    for (const network of Object.keys(hub)) {
        if (!Object.prototype.hasOwnProperty.call(indexer, network)) {
            mismatches.push(indexerKey + ': indexer network key is missing: ' + network);
        } else if (armingRank(hub[network]) < armingRank(indexer[network])) {
            mismatches.push(hubKey + ': hub arms ' + network + ' at ' + hub[network] +
                ' before indexer ' + indexerKey + ' at ' + indexer[network]);
        }
    }
    return mismatches;
}

describe('hub-only gate rows stay behind their indexer twins', function () {
    it('detects an early hub row and a missing indexer row or network key', function () {
        const early = compareRows('hub.EARLY', 'indexer.EARLY', { mainnet: 9 }, { mainnet: 10 });
        const missingRow = compareRows('hub.MISSING', 'indexer.MISSING', { mainnet: 9 }, undefined);
        const missingKey = compareRows('hub.KEY', 'indexer.KEY', { mainnet: 9, testnet: 20 }, { mainnet: 9 });
        assert.match(early.join('\n'), /hub arms mainnet at 9 before indexer/);
        assert.match(missingRow.join('\n'), /indexer row is missing/);
        assert.match(missingKey.join('\n'), /indexer network key is missing: testnet/);
    });

    it('never arms a mapped hub row before the indexer and keeps mainnet equal', function () {
        const verdict = siblingCheckout(__dirname, INDEXER_GATES_DIR);
        if (!skipOrFail(this, verdict, 'the hub-only row to indexer gate parity guard')) return;
        const wanted = new Set(ROWS.map((row) => row.indexer));
        const indexerRows = readGateRows(verdict.path, wanted);
        for (const row of ROWS) {
            const hub = registry.get(row.hub);
            const indexer = indexerRows.get(row.indexer);
            assert.deepEqual(compareRows(row.hub, row.indexer, hub, indexer), []);
            assert.equal(hub.mainnet, indexer.mainnet,
                row.hub + ' mainnet must equal its indexer twin at the release boundary');
        }
    });
});
