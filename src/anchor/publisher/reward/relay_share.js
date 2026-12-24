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
 * ANCHOR publisher - how relaying peers share the deferred reward queue
 *
 * A relayed reward is queued before its anchor is proven, and one genuine quorum
 * can be relayed under any number of anchor txids. These rules keep one member from
 * using the queue up, and from holding the reward watermark down.
 *
 ********************************************************************/

'use strict';

const { anchorRewardDeriveHeight } = require('../../../consensus/gates/anchor_reward_gate.js');

// Each relaying peer's queued entry count and oldest key; this hub's own publishes are not counted.
function relayShares(queue){
    const shares = new Map();
    for(const [key, entry] of queue){
        if(entry.federate) continue;
        const relayer = String(entry.relayer || '');
        const share = shares.get(relayer);
        if(share) share.count += 1;
        else shares.set(relayer, { count: 1, oldest: key });
    }
    return shares;
}

// The key to drop from a full queue so `incoming` fits, or null to refuse it. The peer
// holding the most relayed entries gives up its own oldest, so a member that floods the
// queue only displaces itself. A relay is admitted only while its peer holds fewer.
function relayedKeyToDrop(queue, incoming){
    const shares = relayShares(queue);
    let largest = null;
    for(const share of shares.values())
        if(largest === null || share.count > largest.count) largest = share;
    if(largest === null || incoming.federate) return largest && largest.oldest;
    const own = shares.get(String(incoming.relayer || ''));
    return largest.count > (own ? own.count : 0) + 1 ? largest.oldest : null;
}

// Does the publisher itself now relay an entry another peer relayed first? The entry then
// counts against the publisher, so the first peer's flood cannot push it out.
function publisherTakesOver(entry, incoming){
    return !entry.federate && !incoming.federate && Boolean(incoming.relayer) &&
        incoming.relayer === incoming.publisher && entry.relayer !== incoming.relayer;
}

// Has the BTC tip reached the height where this snapshot's reward is derived? A relayed
// entry stops holding the watermark there: the derive horizon is sized past the longest
// honest write lag, and a member with several attested rewards could otherwise keep the
// watermark down by queuing one after another. An unknown tip keeps the hold.
function relayHoldLapsed(snapshotBlock, btcTip){
    return Number.isSafeInteger(btcTip) && btcTip >= anchorRewardDeriveHeight(snapshotBlock);
}

module.exports = { relayedKeyToDrop, publisherTakesOver, relayHoldLapsed };
