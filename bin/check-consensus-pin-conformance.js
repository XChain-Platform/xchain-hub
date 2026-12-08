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
 **********************************************************************
 *
 * Check every shipped network against the canonical consensus pins used by
 * both local and hosted CI.
 *
 ********************************************************************/

'use strict';

const path = require('path');

const NETWORKS = Object.freeze(['mainnet', 'testnet', 'regtest']);

function repoRoot(args) {
    if (args.length === 0) return path.resolve(__dirname, '..');
    if (args.length === 2 && args[0] === '--root') return path.resolve(args[1]);
    throw new Error('usage: node bin/check-consensus-pin-conformance.js [--root <path>]');
}

function check(root) {
    const coins = require(path.join(root, 'src/coins'));
    for (const network of NETWORKS) {
        const result = coins.verifyConsensusPin(network);
        // Keep a legitimately unarmed mainnet red until its release pins it; never
        // let a skipped verification report conformance for a listed network.
        if (result && result.skipped)
            throw new Error('consensus pin unexpectedly unarmed for ' + network);
    }
}

function main(args) {
    check(repoRoot(args));
    console.log('consensus pin conformance OK (mainnet, testnet, regtest)');
}

if (require.main === module) main(process.argv.slice(2));

module.exports = { NETWORKS, check, main, repoRoot };
