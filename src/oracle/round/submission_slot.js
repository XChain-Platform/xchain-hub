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
 * XChain Hub - Oracle Round: which slot a submission is filed under
 *
 * A round's submission map is keyed by the sender address, which the envelope
 * only claims. The transport ties an address to a key for registered senders
 * alone, so any admitted key can claim the address of a validator known only
 * from chain stake. From the activation on, a claimed address that a different
 * key already holds no longer drops the later submission: it is filed under a
 * key of its own and carries the address it claimed. A round in which every
 * address is claimed by one key files exactly as it does below the activation.
 *
 ********************************************************************/

'use strict';

const gateRegistry = require('../../consensus/gate_registry.js');
const { roundStartSeconds } = require('../../xchain_price_activation.js');

const SLOT_GATE = 'oracle/round/submission_slot.CONTESTED_SUBMISSION_SLOT_ACTIVATION';

// Judged on the round's canonical start instant, which every hub derives from the
// shared epoch and interval, so one round gets one answer across the federation.
function contestedSlotsActive(oracleRound, round) {
    const start = roundStartSeconds(round, oracleRound.epochStart, oracleRound.roundInterval);
    if (start === null) return false;
    return gateRegistry.activeAt(SLOT_GATE, oracleRound.hub && oracleRound.hub.network, null, null, start);
}

// The map key for this submission, or null when its slot is taken and it must be dropped.
function submissionSlot(oracleRound, roundSubs, round, sender, pubkey) {
    if (!roundSubs.has(sender)) return sender;
    const holder = roundSubs.get(sender);
    if (!pubkey || !holder || holder.pubkey === pubkey) return null;
    if (!contestedSlotsActive(oracleRound, round)) return null;
    // A sender is free text, so it could spell the first derived key too. Each step
    // must meet another entry of the capped map, so the walk ends.
    let slot = sender + '#' + pubkey;
    while (roundSubs.has(slot)) slot += '#' + pubkey;
    return slot;
}

// The address an entry was submitted under: its own field when the slot was
// contested, the map key otherwise.
function submitterAddress(slot, submission) {
    return (submission && submission.claimedSender) || slot;
}

// Every submitter address in sorted order.
function submitterAddresses(submissions) {
    return [...submissions].map(([slot, submission]) => submitterAddress(slot, submission)).sort();
}

// The lowest submitter address other than the leader's. The leader's own entry is left out,
// and so is any entry another key filed under the leader's address: that address resolves to
// the hub presumed dead, so electing it would leave the round with no proposer.
function fallbackBesideLeader(submissions, leaderSlot, leader) {
    const leaderAddr = (leader && leader.addr) || submitterAddress(leaderSlot, submissions.get(leaderSlot));
    const others = [...submissions].filter(([slot, submission]) =>
        slot !== leaderSlot && submitterAddress(slot, submission) !== leaderAddr);
    return submitterAddresses(others)[0];
}

module.exports = { SLOT_GATE, submissionSlot, submitterAddress, submitterAddresses, fallbackBesideLeader };
