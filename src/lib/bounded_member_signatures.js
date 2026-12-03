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
 *********************************************************************/

'use strict';

const ValidatorIdentity = require('../validators/identity.js');

// Bound peer-controlled signature work to one verification per allowed member.
// requireHexShape skips entries that are not exact 64/128 hex before verifying; callers
// whose stored rows may hold signatures the lenient verify accepts leave it off.
function boundedMemberSignatures(signatures, allowedPubkeys, canonical, options){
    if(!Array.isArray(signatures) || !(allowedPubkeys instanceof Set)) return null;
    if(signatures.length > allowedPubkeys.size * 2) return null;
    const requireHexShape = !!(options && options.requireHexShape);
    const attempted = new Set();
    const verified = [];
    for(const entry of signatures){
        const pubkey = String(entry && entry.pubkey || '').toLowerCase();
        const sig = String(entry && entry.sig || '');
        if(!pubkey || !allowedPubkeys.has(pubkey) || attempted.has(pubkey)) continue;
        if(requireHexShape && (!/^[0-9a-f]{64}$/i.test(pubkey) || !/^[0-9a-f]{128}$/i.test(sig))) continue;
        attempted.add(pubkey);
        if(ValidatorIdentity.verify(canonical, sig, pubkey)) verified.push({ pubkey, sig });
    }
    return verified;
}

module.exports = { boundedMemberSignatures };
