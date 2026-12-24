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
 * XChain Hub - Oracle round PRESENCE
 *
 * Presence is a weaker and far more comparable claim than price: for each round
 * in a range, did this hub record the round AT ALL, and with what outcome class?
 * Testnet rounds 25-27 (2026-08-28) finalized on nobody and left rows on exactly
 * one of five validators, and nothing in the hub surfaced that: getpricesnapshots
 * returns the rows a hub HAS, so a hub that holds nothing for a round looks
 * identical to a hub asked about a round that never existed.
 *
 * The fold below turns a range of price_snapshots rows into one row per round,
 * classified into a small stable vocabulary, plus the explicit `missing` list and
 * a digest over (round, status) pairs. Two hubs agree iff their digests match over
 * the same range; when they differ, `missing` and the per-round statuses say where.
 *
 * Deliberately NOT part of the digest: pair counts, prices, reference blocks. Pair
 * COUNT legitimately differs between hubs (the derived-pair activation gate is
 * round-keyed, and a per-pair drop marker writes a skipped row for some pairs of an
 * otherwise finalized round), so folding it in would make healthy rounds diverge and
 * train operators to ignore the signal. Counts still ride along as detail.
 *
 * A hub that catches up from its peers stores finalized producer rounds only. Pushed and
 * batch-sourced rounds come from this hub's own chain ingest, including the indexer push queue
 * and batch restore. Until ingest delivers a missed round, this hub can read missing beside a
 * peer's finalized result. Skipped and disputed rows are also local state. The check keeps
 * flagging each difference rather than tolerating it.
 */
'use strict';

const crypto = require('crypto');

// Outcome classes, most-to-least authoritative. A round with ANY finalized pair
// finalized here. Any disputed pair records a reorg retraction; skipped wins only
// when every recognized row is skipped. Missing is the absence this module exposes.
const STATUS_FINALIZED = 'finalized';
const STATUS_SKIPPED   = 'skipped';
const STATUS_DISPUTED  = 'disputed';
const STATUS_MISSING   = 'missing';

// Cap on how many rounds one presence answer covers. A comparison is only useful
// when both hubs are asked about the same range, and an unbounded range turns a
// cheap health probe into a table scan.
const MAX_RANGE = 1000;
const DEFAULT_RANGE = 50;

// Number('') and Number(null) are both 0, so an absent bound would silently become
// round 0 and make the answer claim every round since genesis is missing. Reject the
// empty-ish values explicitly rather than trusting Number.isFinite alone.
// Unsafe magnitudes go too: at or past 2^53 an increment is a no-op, so the emit
// loop below can never pass a bound of that size (a finite bound is not a reachable
// one). Rejecting it here makes the module safe for every caller, not just the RPC.
function toInt(v) {
    if (v === null || v === undefined || v === '' || typeof v === 'boolean') return null;
    let n = Number(v);
    if (!Number.isFinite(n)) return null;
    n = Math.trunc(n);
    return Number.isSafeInteger(n) ? n : null;
}

// Fold price_snapshots rows (any order, any subset of the range) into one entry
// per round of [fromRound, toRound]. Rows outside the range are ignored, so the
// caller may hand over a wider result set than it asked about.
function summarizeRoundPresence(rows, fromRound, toRound) {
    let from = toInt(fromRound);
    let to   = toInt(toRound);
    if (from === null || to === null || to < from) return { rounds: [], missing: [], digest: null };

    let byRound = new Map();
    for (let row of (rows || [])) {
        let r = toInt(row && row.round_number);
        if (r === null || r < from || r > to) continue;
        let entry = byRound.get(r);
        if (!entry) {
            entry = { round: r, pairs: 0, finalized_pairs: 0, skipped_pairs: 0, disputed_pairs: 0,
                      reference_block: null, block_timestamp: null };
            byRound.set(r, entry);
        }
        entry.pairs++;
        if (row.status === STATUS_FINALIZED)      entry.finalized_pairs++;
        else if (row.status === STATUS_SKIPPED)   entry.skipped_pairs++;
        else if (row.status === STATUS_DISPUTED)  entry.disputed_pairs++;
        // The anchor is per-round, so the lowest non-null value any pair carries is
        // the round's. Kept as detail: two hubs disagreeing on a round's BTC anchor
        // is a different (and rarer) fault than disagreeing on its presence.
        let block = toInt(row.reference_block);
        if (block !== null && (entry.reference_block === null || block < entry.reference_block))
            entry.reference_block = block;
        let ts = toInt(row.block_timestamp);
        if (ts !== null && (entry.block_timestamp === null || ts < entry.block_timestamp))
            entry.block_timestamp = ts;
    }

    let out = [];
    let missing = [];
    // Count the rounds out rather than comparing against `to`: a comparison-driven
    // loop is only as bounded as its increment, and one answer never carries more
    // than MAX_RANGE rounds regardless of the span a caller hands in.
    let span = Math.min(to - from + 1, MAX_RANGE);
    for (let i = 0; i < span; i++) {
        let r = from + i;
        let entry = byRound.get(r);
        if (!entry) {
            missing.push(r);
            out.push({ round: r, status: STATUS_MISSING, pairs: 0, finalized_pairs: 0,
                       skipped_pairs: 0, disputed_pairs: 0, reference_block: null, block_timestamp: null });
            continue;
        }
        entry.status = entry.finalized_pairs > 0 ? STATUS_FINALIZED
                     : entry.disputed_pairs  > 0 ? STATUS_DISPUTED
                     : entry.skipped_pairs   > 0 ? STATUS_SKIPPED
                     : STATUS_MISSING;   // rows with an unrecognised status: presence unproven
        out.push(entry);
    }

    return { rounds: out, missing: missing, digest: presenceDigest(out) };
}

// One comparable string over the whole range. Round order is the range's own, so
// two hubs asked about the same range hash the same sequence.
function presenceDigest(rounds) {
    let canonical = (rounds || []).map(r => r.round + ':' + r.status).join('|');
    return crypto.createHash('sha256').update(canonical).digest('hex');
}

// Compare presence answers from several hubs over the SAME range. Returns the
// rounds where they disagree, each with the per-hub status, so an operator sees
// "round 26: validator03 skipped, everyone else missing" rather than a bare
// "digests differ". `answers` is [{ hub, presence }].
//
// Two invariants the statuses map alone cannot hold. One vote per hub identity: the
// map is keyed by the hub string, so a repeated endpoint would overwrite its own
// statuses and diverge from nothing. And fewer than two usable answers is never
// agreement: one unchallenged answer proves nothing, and reporting it as agreement
// is a false all-clear on exactly the federation check this module exists for.
function comparePresence(answers) {
    let entries = [];
    let seenHubs = new Set();
    for (let a of (answers || [])) {
        if (!a || !a.presence || !Array.isArray(a.presence.rounds)) continue;
        if (seenHubs.has(a.hub)) continue;
        seenHubs.add(a.hub);
        entries.push(a);
    }
    if (entries.length < 2) return { agreed: false, divergent: [], hubs: entries.length };

    let byRound = new Map();
    for (let { hub, presence } of entries) {
        for (let r of presence.rounds) {
            if (!byRound.has(r.round)) byRound.set(r.round, {});
            byRound.get(r.round)[hub] = r.status;
        }
    }

    let divergent = [];
    for (let round of [...byRound.keys()].sort((a, b) => a - b)) {
        let perHub = byRound.get(round);
        let seen = new Set();
        for (let hub of entries.map(e => e.hub)) seen.add(perHub[hub] || STATUS_MISSING);
        if (seen.size > 1) divergent.push({ round: round, statuses: perHub });
    }
    return { agreed: divergent.length === 0, divergent: divergent, hubs: entries.length };
}

// Advisory only, and never part of the digest or of 'agreed': a round every hub finalized can still
// hold a different number of finalized pairs on each, and only a short count shows a hub that
// stored part of a round. Skipped and missing pairs are left out, since a hub that caught up from
// its peers never receives their skipped markers and that difference is not a fault. Only hubs
// that finalized the round are compared; one that did not already shows as divergent.
function comparePairCounts(answers) {
    let byRound = new Map();
    let seenHubs = new Set();
    for (let a of (answers || [])) {
        if (!a || !a.presence || !Array.isArray(a.presence.rounds) || seenHubs.has(a.hub)) continue;
        seenHubs.add(a.hub);
        for (let r of a.presence.rounds) {
            if (r.status !== STATUS_FINALIZED) continue;
            if (!byRound.has(r.round)) byRound.set(r.round, {});
            byRound.get(r.round)[a.hub] = r.finalized_pairs;
        }
    }
    let differing = [];
    for (let round of [...byRound.keys()].sort((x, y) => x - y)) {
        let counts = byRound.get(round);
        if (new Set(Object.values(counts)).size > 1) differing.push({ round: round, finalized_pairs: counts });
    }
    return differing;
}

module.exports = {
    summarizeRoundPresence,
    presenceDigest,
    comparePresence,
    comparePairCounts,
    MAX_RANGE,
    DEFAULT_RANGE,
    STATUS_FINALIZED,
    STATUS_SKIPPED,
    STATUS_DISPUTED,
    STATUS_MISSING
};
