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
 * can be relayed under any number of anchor txids. These rules decide which entry
 * leaves a full queue, so invented txids never cost an honest publisher its slot, and
 * keep a relay from holding the reward watermark down.
 *
 * Three kinds of entry share the queue. A local entry (`federate`) is this hub's own
 * publish. A relayed entry lists the peers that sent it (`relayers`). An unattributed
 * entry has neither: an older version journaled it without its sender.
 *
 ********************************************************************/

'use strict';

const { anchorRewardDeriveHeight } = require('../../../consensus/gates/anchor_reward_gate.js');

// Queued txids one relayer keeps for one reward once the queue is full. A publisher sends
// a txid only after proving it mined, and a second one only when an anchor it had given up
// on and its replacement were both mined. Either proves the reward, so two is enough.
const TXIDS_PER_RELAYER_REWARD = 2;

const isRelayed = entry => !entry.federate && Array.isArray(entry.relayers);

function rewardOf(entry){
    return [entry.network, entry.rewardType, entry.roundReference, entry.snapshotBlock, entry.publisher].join('|');
}

// The relayers that hold each entry within the bound, their newest txids counted first.
// An entry nobody holds within the bound is surplus.
function holdersWithinBound(relayed){
    const counts = new Map(), holders = new Map();
    for(const entry of [...relayed].reverse()){
        holders.set(entry, entry.relayers.filter(relayer => {
            const slot = rewardOf(entry) + '|' + relayer;
            counts.set(slot, (counts.get(slot) || 0) + 1);
            return counts.get(slot) <= TXIDS_PER_RELAYER_REWARD;
        }));
    }
    return holders;
}

// The oldest entry of the owner with the most entries. With `forOwner`, only when that owner
// would still hold at least as many as `forOwner` does after the swap, else null.
function oldestOfLargestShare(entries, ownerOf, forOwner){
    const shares = new Map();
    for(const entry of entries){
        const share = shares.get(ownerOf(entry));
        if(share) share.count += 1;
        else shares.set(ownerOf(entry), { count: 1, oldest: entry });
    }
    let largest = null;
    for(const share of shares.values())
        if(largest === null || share.count > largest.count) largest = share;
    if(largest === null) return null;
    const own = forOwner === undefined ? -1 : (shares.get(forOwner) || { count: 0 }).count;
    return largest.count > own + 1 ? largest.oldest : null;
}

// The relayed entry a full queue gives up for `incoming`, or null when it gives up none.
// Surplus txids go first. Then entries their publisher did not send, because this software
// relays only its own rewards, so no honest hub depends on one. Entries a publisher sent
// itself give way only while another publisher holds more of them.
function relayedEntryToDrop(relayed, incoming){
    const holders = holdersWithinBound(incoming.federate ? relayed : relayed.concat(incoming));
    const surplus = relayed.find(entry => holders.get(entry).length === 0);
    if(surplus) return surplus;
    const sentByPublisher = entry => holders.get(entry).includes(entry.publisher);
    const own    = relayed.filter(sentByPublisher);
    const others = relayed.filter(entry => !sentByPublisher(entry));
    const firstHolder = entry => holders.get(entry)[0], publisher = entry => entry.publisher;
    if(incoming.federate)
        return oldestOfLargestShare(others, firstHolder) || oldestOfLargestShare(own, publisher);
    if(!sentByPublisher(incoming)) return oldestOfLargestShare(others, firstHolder, firstHolder(incoming));
    return oldestOfLargestShare(others, firstHolder) || oldestOfLargestShare(own, publisher, incoming.publisher);
}

// The key to drop from a full queue so `incoming` fits, or null to refuse it. A relay takes
// only an expired or a relayed entry, never a local or an unattributed one. A local entry
// always fits: after the relays it takes the oldest unattributed entry, then the oldest local.
function keyToDrop(queue, incoming, isExpired){
    const entries = [...queue.values()];
    const entry = entries.find(e => !e.federate && isExpired(e)) ||
        relayedEntryToDrop(entries.filter(isRelayed), incoming) ||
        (incoming.federate ? entries.find(e => !e.federate) || entries[0] : null);
    if(!entry) return null;
    for(const [key, queued] of queue) if(queued === entry) return key;
    return null;
}

// The queue entry for a new reward attestation, with the peer that relayed it.
function newQueueEntry(e, now){
    const { relayer, ...entry } = e;
    entry.at = now;
    if(!entry.federate) entry.relayers = [String(relayer || '')];
    return entry;
}

// The entry that replaces a queued one when the same reward and txid arrive again, or null
// to keep it. This hub's own publish and the publisher's own relay replace what another peer
// sent first, whose checkpoint fields may be wrong and whose lifetime may be nearly over.
// An unattributed entry takes the publisher's fields but keeps its age, so it still expires.
function replacementEntry(entry, e, now){
    if(entry.federate) return null;
    const next = newQueueEntry(e, now);
    if(next.federate) return next;
    const relayer = next.relayers[0];
    if(relayer !== String(e.publisher)) return null;
    if(!isRelayed(entry)){
        delete next.relayers;
        return Object.assign(next, { at: entry.at });
    }
    if(entry.relayers.includes(relayer)) return null;
    return Object.assign(next, { relayers: entry.relayers.concat(relayer) });
}

// Has the BTC tip reached the height where this snapshot's reward is derived? A relayed
// entry stops holding the watermark there: the derive horizon is sized past the longest
// honest write lag, and a member with several attested rewards could otherwise keep the
// watermark down by queuing one after another. An unknown tip keeps the hold.
function relayHoldLapsed(snapshotBlock, btcTip){
    return Number.isSafeInteger(btcTip) && btcTip >= anchorRewardDeriveHeight(snapshotBlock);
}

module.exports = {
    TXIDS_PER_RELAYER_REWARD, isRelayed, keyToDrop, newQueueEntry, replacementEntry, relayHoldLapsed
};
