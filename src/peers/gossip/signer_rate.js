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
 **********************************************************************
 *
 * Gossip rate budgets sized by the verified signer set
 *
 ********************************************************************/

'use strict';

const { notePeerReject } = require('../../consensus/diagnostics');
const { getLogger } = require('../../observability');
const logger = getLogger();

// The message ceiling of one established federation link.
function establishedLinkLimit(pm) {
    // Unsigned traffic has no signer budget behind this guard, so it gets no extra room.
    if (!pm.requireSigs) return pm.knownMsgRateLimit;
    const signerKeys = new Set();
    if (pm.effectiveSignerSet) {
        for (const key of pm.effectiveSignerSet) signerKeys.add(String(key).toLowerCase());
    }
    if (pm.validatorPubkeys) {
        for (const key of pm.validatorPubkeys.values()) {
            if (key) signerKeys.add(String(key).toLowerCase());
        }
    }
    return pm.knownMsgRateLimit * (signerKeys.size + 1);
}

// A verified origin gets its own budget after dedup. Keying on the proven key,
// not the claimed sender, prevents one member from minting buckets by rotating
// unregistered sender names. Over-budget messages are neither emitted nor relayed.
function admitVerifiedSigner(pm, envelope, verdict) {
    if (!verdict.verifiedKey) return true;
    const rateKey = 'signer:' + verdict.verifiedKey;
    if (pm.checkSignerRate(rateKey, pm.knownMsgRateLimit)) return true;
    logger.warn('P2P: Rate limit exceeded for signer ' + verdict.verifiedKey +
        ' (' + envelope.sender + '); dropping message');
    notePeerReject({ peer: envelope.sender, reason: 'sender_rate_limit' });
    return false;
}

module.exports = { establishedLinkLimit, admitVerifiedSigner };
