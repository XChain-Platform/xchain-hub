'use strict';

// Copyright © 2025-2026 Dankest, LLC
// SPDX-License-Identifier: AGPL-3.0-or-later

// Hold the reward watermark while the anchor publisher has not read its journal. The entries
// saved there are open rounds this hub cannot see yet, so the queue's own floor misses them.

const { ANCHOR_REWARD_MIRROR_MATURITY } = require('../../../consensus/gates/anchor_reward_gate.js');

const TABLE = 'anchor_reward_attestations';

function createRewardJournalHold() {
    // The entry published when the hold began, or -1 when there was none.
    let held = null;

    // The greatest height the entry may claim now, or null when nothing holds it. The claim stays
    // where it was, except that it follows the BTC tip at the maturity distance: an indexer at
    // block B asks for B less the maturity, so a journal that is never read cannot stall it, and
    // a saved entry that old has outlived its place in the queue.
    function cap(publisher, watermark, btcTip) {
        const unread = Boolean(publisher) && typeof publisher.rewardJournalUnread === 'function' && publisher.rewardJournalUnread();
        if (!unread) {
            held = null;
            return null;
        }
        if (held === null) {
            const published = (watermark.heights()[TABLE] || {}).BTC;
            held = Number.isSafeInteger(published) ? published : -1;
        }
        return Number.isSafeInteger(btcTip) ? Math.max(held, btcTip - ANCHOR_REWARD_MIRROR_MATURITY) : held;
    }

    return { cap };
}

module.exports = { createRewardJournalHold };
