'use strict';

// Copyright © 2025–2026 Dankest, LLC
// Based on XChain Platform by Dankest, LLC – https://dankest.llc
//
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// This file is part of XChain Platform. Licensed under the GNU Affero
// General Public License v3.0 or later; see LICENSE.md. A commercial
// license (without AGPL source-disclosure terms) is available -
// contact legal@dankest.llc.

const swq = require('../../consensus/stake_weighted_quorum.js');
const { noObjectFields } = require('../../lib/canonical_int.js');
const { registerCatchupVerifier } = require('../../peers/hub_db/catchup_verifiers.js');
const {
    catchupHub,
    rememberAuthoritativeCapabilitySnapshot
} = require('../../peers/hub_db/catchup_context.js');
const { DERIVED_CAPABILITIES } = require('./derived_capabilities.js');

const MAX_CONSECUTIVE_READ_FAILURES = 3;
const READS_FAILING_REASON = 'catch-up indexer reads failing; table left behind';

const capabilitySet = new Set(DERIVED_CAPABILITIES);
const CAPABILITY_STORED_FIELDS = Object.freeze([
    'snapshot_block', 'capability', 'signing_pubkey', 'amount', 'source', 'btc_chain_id'
]);

function refusal(reason) {
    return { ok: false, reason };
}

function validBlock(value) {
    const block = Number(value);
    return Number.isSafeInteger(block) && block >= 0 ? block : null;
}

function rowIdentity(row) {
    if (!noObjectFields(row, CAPABILITY_STORED_FIELDS)) return null;
    const block = validBlock(row.snapshot_block);
    const capability = String(row.capability == null ? '' : row.capability);
    const pubkey = String(row.signing_pubkey == null ? '' : row.signing_pubkey).toLowerCase();
    if (block === null || !capabilitySet.has(capability) || !/^[0-9a-f]{64}$/.test(pubkey)) return null;
    return {
        block,
        capability,
        pubkey,
        source: String(row.source == null ? '' : row.source),
        amount: String(row.amount == null ? '' : row.amount)
    };
}

function matchingSnapshotRow(validators, identity, weighted) {
    return validators.some((validator) => {
        const pubkey = String(validator && validator.pubkey || '').toLowerCase();
        const source = weighted ? String(validator && validator.source != null ? validator.source : '') : '';
        const amountValue = weighted ? validator && validator.weight : validator && validator.amount;
        const amount = String(amountValue == null ? '' : amountValue);
        return pubkey === identity.pubkey && source === identity.source && amount === identity.amount;
    });
}

// Return the consensus-input monitor of the hub this walk reads through; while its rate-limit
// backoff is open, a snapshot read returns null without asking the indexer.
function localInputMonitor(db) {
    const hub = catchupHub({ db });
    const monitor = hub && hub.capabilitySnapshot && hub.capabilitySnapshot.monitor;
    return monitor && typeof monitor.inBackoff === 'function' ? monitor : null;
}

// One memo per walk: each snapshot block is read from the indexer at most once, failed
// results included, new reads are spaced apart, and a run of failures ends reads for the walk.
function createIndexerReadMemo(db, intervalMs) {
    const results = new Map();
    let lastReadAt = null;
    let consecutiveFailures = 0;
    // Name the local monitor in backoffMonitor when a null read fell inside, or opened, its rate-limit
    // backoff: the row is still refused unverified, but the peer is not what failed.
    const memo = { failedServes: 0, backoffMonitor: null };
    async function fetchFresh(method, capability, block) {
        if (consecutiveFailures >= MAX_CONSECUTIVE_READ_FAILURES) {
            memo.failedServes += 1;
            throw new Error(READS_FAILING_REASON);
        }
        if (intervalMs > 0 && lastReadAt !== null) {
            const wait = lastReadAt + intervalMs - Date.now();
            if (wait > 0) await new Promise(resolve => setTimeout(resolve, wait));
        }
        lastReadAt = Date.now();
        const monitor = localInputMonitor(db);
        const backoffBefore = Boolean(monitor && monitor.inBackoff());
        let snapshot = null;
        try { snapshot = await catchupHub({ db }).capabilitySnapshot[method](capability, block); }
        catch (e) { snapshot = null; }
        if (!snapshot || !Array.isArray(snapshot.validators)) snapshot = null;
        else rememberAuthoritativeCapabilitySnapshot({ db }, method, capability, block, snapshot);
        if (snapshot === null && monitor && (backoffBefore || monitor.inBackoff())) memo.backoffMonitor = monitor;
        consecutiveFailures = snapshot ? 0 : consecutiveFailures + 1;
        return snapshot;
    }
    memo.read = async (method, capability, block) => {
        const key = method + ':' + capability + ':' + block;
        if (!results.has(key)) results.set(key, await fetchFresh(method, capability, block));
        const snapshot = results.get(key);
        if (snapshot === null) memo.failedServes += 1;
        return snapshot;
    };
    return memo;
}

async function verifyCapabilitySnapshotRow(row, context) {
    const identity = rowIdentity(row);
    if (!identity) return refusal('malformed capability snapshot row');

    const hub = catchupHub(context);
    const snapshots = hub && hub.capabilitySnapshot;
    if (!hub || !snapshots) return refusal('local capability snapshot resolver is unavailable');

    const weighted = swq.isStakeWeightedQuorumActive(identity.block, hub.network);
    const method = weighted ? 'getWeightSnapshot' : 'getSnapshot';
    if (typeof snapshots[method] !== 'function') return refusal('local capability snapshot resolver is unavailable');

    const snapshot = context && typeof context.readCapabilitySnapshot === 'function'
        ? await context.readCapabilitySnapshot(method, identity.capability, identity.block)
        : await snapshots[method](identity.capability, identity.block);
    if (!snapshot || !Array.isArray(snapshot.validators)) return refusal('local capability snapshot is unresolved');
    if (snapshot.truncated === true) return refusal('local capability snapshot is truncated');
    rememberAuthoritativeCapabilitySnapshot(context, method, identity.capability, identity.block, snapshot);
    if (!matchingSnapshotRow(snapshot.validators, identity, weighted)) {
        return refusal('row is absent from the local capability snapshot');
    }
    return { ok: true };
}

registerCatchupVerifier('capability_snapshots', verifyCapabilitySnapshotRow);

module.exports = {
    verifyCapabilitySnapshotRow,
    createIndexerReadMemo,
    READS_FAILING_REASON,
    rowIdentity,
    matchingSnapshotRow
};
