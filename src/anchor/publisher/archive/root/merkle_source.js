/*********************************************************************
 *
 * Copyright © 2025-2026 Dankest, LLC
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * XChain Hub - the one door to the canonical archive row Merkle helpers
 *
 ********************************************************************/

'use strict';

const merkle = require('../../../../consensus/merkle.js');

// Resolves the one consensus Merkle module the hub reads, the byte twin of the indexer's.
function canonicalMerkle(){
    return merkle;
}

module.exports = { canonicalMerkle };
