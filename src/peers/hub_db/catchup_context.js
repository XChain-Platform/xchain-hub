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

const hubsByDb = new WeakMap();
const authoritativeSnapshotsByDb = new WeakMap();

function contextDb(context) {
    const hub = context && context.hub;
    return (context && context.db) || (hub && hub.db) || null;
}

function contextNetwork(context) {
    const hub = catchupHub(context);
    return String((context && context.network != null ? context.network : hub && hub.network) || '');
}

function snapshotKey(network, method, capability, block) {
    return String(network) + ':' + String(method) + ':' + String(capability) + ':' + Number(block);
}

function rememberCatchupHub(hub) {
    if (!hub || !hub.db || (typeof hub.db !== 'object' && typeof hub.db !== 'function')) return false;
    hubsByDb.set(hub.db, hub);
    return true;
}

function catchupHub(context) {
    if (context && context.hub) return context.hub;
    const db = contextDb(context);
    if (!db || (typeof db !== 'object' && typeof db !== 'function')) return null;
    return hubsByDb.get(db) || null;
}

function rememberAuthoritativeCapabilitySnapshot(context, method, capability, block, snapshot) {
    const db = contextDb(context);
    if (!db || (typeof db !== 'object' && typeof db !== 'function')) return false;
    if (!snapshot || !Array.isArray(snapshot.validators) || snapshot.truncated === true) return false;
    let snapshots = authoritativeSnapshotsByDb.get(db);
    if (!snapshots) {
        snapshots = new Map();
        authoritativeSnapshotsByDb.set(db, snapshots);
    }
    snapshots.set(snapshotKey(contextNetwork(context), method, capability, block), Object.assign({}, snapshot, {
        validators: snapshot.validators.map(validator => Object.assign({}, validator))
    }));
    return true;
}

function authoritativeCapabilitySnapshot(context, method, capability, block) {
    const db = contextDb(context);
    if (!db || (typeof db !== 'object' && typeof db !== 'function')) return null;
    const snapshots = authoritativeSnapshotsByDb.get(db);
    return snapshots
        ? snapshots.get(snapshotKey(contextNetwork(context), method, capability, block)) || null
        : null;
}

module.exports = {
    rememberCatchupHub,
    catchupHub,
    rememberAuthoritativeCapabilitySnapshot,
    authoritativeCapabilitySnapshot
};
