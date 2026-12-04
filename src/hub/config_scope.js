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
 * XChain Hub - Config Scope
 *
 * Splits a coin/network/module config tree into the part that stays on this
 * hub and the part the federation agrees on. Transport and credential keys
 * (hosts, ports, DB users and passwords, hub_url) describe one operator's own
 * services, so they never enter config consensus: a proposer would hand its
 * passwords to every peer, and a leader could repoint every peer's indexer and
 * database. Only the allowlisted fee, schedule and staking params are shared.
 *
 ********************************************************************/

'use strict';

const PARAMETER_LIST     = ["host", "port", "service_port", "db_host", "db_port", "name", "user", "pass", "self_sync", "hub_url"];
const OPERATIONAL_PARAMS = new Set(["GAS_PRICE", "ACTIVATION_DELAY_BLOCKS", "EXPIRATION_FEE_PER_DAY"]);
const JSON_BLOB_PARAMS   = new Set(["GAS_SCHEDULE", "STAKING"]);
const NODE_LOCAL_PARAMS  = new Set(PARAMETER_LIST);
const SHARED_PARAMS      = new Set([...OPERATIONAL_PARAMS, ...JSON_BLOB_PARAMS]);
const FORBIDDEN_KEYS     = new Set(['__proto__', 'constructor', 'prototype']);

function isConfigObject(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// Copy the params of one module that `keep` admits; null when none survive. Reads
// each name the way config_params.js collectParamRows does, so the check and the
// write cannot disagree about which keys a module carries.
function pickParams(moduleLevel, keep) {
    let picked = null;
    for (const param of keep) {
        const value = moduleLevel[param];
        if (value === null || value === undefined) continue;
        if (picked === null) picked = {};
        picked[param] = value;
    }
    return picked;
}

// Rebuild the tree keeping only params in `keep`, dropping levels left empty.
function filterTree(json, keep) {
    let out = {};
    if (!isConfigObject(json)) return out;
    for (const coin of Object.keys(json)) {
        if (FORBIDDEN_KEYS.has(coin) || !isConfigObject(json[coin])) continue;
        for (const network of Object.keys(json[coin])) {
            const networkLevel = json[coin][network];
            if (FORBIDDEN_KEYS.has(network) || !isConfigObject(networkLevel)) continue;
            for (const module of Object.keys(networkLevel)) {
                if (FORBIDDEN_KEYS.has(module) || !isConfigObject(networkLevel[module])) continue;
                const picked = pickParams(networkLevel[module], keep);
                if (picked === null) continue;
                if (!out[coin]) out[coin] = {};
                if (!out[coin][network]) out[coin][network] = {};
                out[coin][network][module] = picked;
            }
        }
    }
    return out;
}

function isEmptyTree(tree) {
    return Object.keys(tree).length === 0;
}

// { local, shared }: local holds only node-local keys, shared only the
// allowlisted federation params. Any other key lands in neither.
function splitConfigDocument(json) {
    return {
        local:  filterTree(json, NODE_LOCAL_PARAMS),
        shared: filterTree(json, SHARED_PARAMS)
    };
}

function sharedConfigOnly(json) {
    return filterTree(json, SHARED_PARAMS);
}

// True when any module in the tree carries a node-local key.
function hasNodeLocalParams(json) {
    return !isEmptyTree(filterTree(json, NODE_LOCAL_PARAMS));
}

module.exports = {
    PARAMETER_LIST,
    OPERATIONAL_PARAMS,
    JSON_BLOB_PARAMS,
    NODE_LOCAL_PARAMS,
    SHARED_PARAMS,
    splitConfigDocument,
    sharedConfigOnly,
    hasNodeLocalParams,
    isEmptyTree
};
