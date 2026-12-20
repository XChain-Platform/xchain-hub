/*********************************************************************
 *
 * Copyright © 2025-2026 Dankest, LLC
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * XChain Hub - the one door to the canonical archive row Merkle helpers
 *
 ********************************************************************/

'use strict';

const merkle = require('@dankest-llc/xchain-sdk/src/merkle.js');

// Resolves the one consensus Merkle module the hub reads, and refuses an SDK release
// that lacks the archive row helpers.
const REQUIRED = ['ARCHIVE_ROW_KINDS', 'archiveRowLeaves', 'fixedMerkleRoot', 'fixedMerkleProof',
    'verifyArchiveRowProof', 'toHex'];

function canonicalMerkle(){
    const missing = REQUIRED.filter(name => merkle[name] === undefined);
    if(missing.length)
        throw new Error('xchain-sdk merkle lacks ' + missing.join(', ') +
            ': the hub needs an SDK release carrying the archive row root helpers');
    return merkle;
}

module.exports = { canonicalMerkle };
