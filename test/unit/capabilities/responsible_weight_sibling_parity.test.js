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

const path = require('path');
const childProcess = require('child_process');
const { expect } = require('chai');
const { siblingCheckout, skipOrFail } = require('../../helpers/sibling_checkout.js');

const INDEXER_DIR = process.env.XCHAIN_INDEXER_DIR
    || path.resolve(__dirname, '../../../../xchain-indexer');
const CAPABILITIES_PATH = path.join(INDEXER_DIR, 'src/api/rpc/capabilities.js');
const HELPER_PATH = path.resolve(__dirname, '../../helpers/responsible_weight_sibling_parity.js');

const SNAPSHOT_BLOCK = 994;
const PK_A = 'a'.repeat(64);
const PK_B = 'b'.repeat(64);
const PK_C = 'c'.repeat(64);
const RESULT_PREFIX = 'RESPONSIBLE_WEIGHT_PARITY=';

function readScenario(name) {
    const stdout = childProcess.execFileSync(process.execPath, [HELPER_PATH, INDEXER_DIR, name], {
        encoding: 'utf8',
        env: Object.assign({}, process.env, {
            XC_ROLLCALL_GATES_REGTEST_ACTIVATION: 'armed',
            INDEXER_COIN: 'BTC',
            INDEXER_NETWORK: 'regtest'
        })
    });
    const line = stdout.trim().split('\n').find(value => value.startsWith(RESULT_PREFIX));
    if (!line) throw new Error('responsible weight parity helper returned no JSON result');
    return JSON.parse(line.slice(RESULT_PREFIX.length));
}

describe('Responsible weight snapshot sibling parity', function () {
    before(function () {
        const verdict = siblingCheckout(__dirname, CAPABILITIES_PATH);
        if (!skipOrFail(this, verdict, 'the responsible weight indexer parity guard')) return;
    });

    it('reads the filtered responsible set and preserves truncation', function () {
        const output = readScenario('filtered');
        const result = output.hub;
        expect(output.activeGates).to.not.be.empty;
        expect(result).to.not.equal(null);
        expect(result.validators.map(row => row.pubkey)).to.deep.equal([PK_B, PK_C]);
        expect(result.truncated).to.equal(true);
        expect(output.requests).to.have.length(1);
        expect(output.requests[0].params).to.deep.equal({
            capability: 'attestation',
            block_index: SNAPSHOT_BLOCK,
            rules_filtered: true
        });
        expect(output.indexer.validators).to.deep.equal(result.validators);
    });

    it('keeps the raw weight read unfiltered and sends no rules flag', function () {
        const output = readScenario('raw');
        const result = output.hub;
        expect(result.validators.map(row => row.pubkey)).to.deep.equal([PK_A, PK_B, PK_C]);
        expect(result.truncated).to.equal(true);
        expect(output.requests).to.have.length(1);
        expect(output.requests[0].params).to.deep.equal({
            capability: 'attestation',
            block_index: SNAPSHOT_BLOCK
        });
        expect(output.indexer.validators).to.deep.equal(result.validators);
    });

    it('fails closed when the sibling omits the rules echo', function () {
        const output = readScenario('echo-mismatch');
        expect(output.hub).to.equal(null);
        expect(output.failureReason).to.equal('echo_mismatch');
    });
});
