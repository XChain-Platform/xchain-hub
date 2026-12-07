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

// Validate GAS_SCHEDULE and STAKING config blobs against a closed schema before proposal and storage.
const { JSON_BLOB_PARAMS } = require('./config_scope.js');
const gateRegistry = require('../consensus/gate_registry.js');

const GATE = 'hub/config_blob_schema.JSON_BLOB_SCHEMA_ACTIVATION';
const MAX_LENGTH = 1024;
const gasKeys = [
    'ISSUE', 'ISSUE_SUBTOKEN', 'EXPIRATION_PER_DAY', 'OWNERSHIP_ESCROW',
    'AIRDROP_PER_RECIPIENT', 'DIVIDEND_PER_RECIPIENT', 'SWEEP_BASE', 'SWEEP_PER_ITEM',
    'CALLBACK_BASE', 'CALLBACK_PER_RECIPIENT', 'XBRIDGE_BASE', 'LIST_SHARE',
    'LIST_SHARED_EDIT_BASE', 'LIST_SHARED_EDIT_PER_ITEM', 'BET_FEED_PER_DAY',
    'BET_PER_CREDIT', 'VM_EXECUTE_BASE', 'VM_DEPLOY_BASE', 'VM_DEPLOY_PER_BYTE',
    'VM_STATE_READ', 'VM_STATE_WRITE', 'VM_STATE_DELETE', 'VM_ORACLE_READ',
    'VM_CROSSCHAIN_READ', 'VM_ATTEST_REQUEST', 'VM_XCALL_REQUEST', 'VM_XCALL_CALLBACK',
    'VM_EMISSION', 'VM_COMPUTATION', 'VM_GUARD_GAS_CEILING'
];

const gas = value => Number.isSafeInteger(value) && value >= 0;
const blocks = value => gas(value) && value <= 2147483647;
const bps = value => gas(value) && value <= 10000;
const amount = value => typeof value === 'string' &&
    /^(0|[1-9][0-9]{0,15})(\.[0-9]{1,8})?$/.test(value);
const slash = { BOUNTY_BPS: bps, BOUNTY_FLOOR: amount, BOUNTY_CAP: amount };
const capability = { MIN_STAKE: amount, SLASH: slash };
const schemas = {
    GAS_SCHEDULE: Object.fromEntries(gasKeys.map(key => [key, gas])),
    STAKING: {
        COOLDOWN_BLOCKS: blocks,
        ACTIVATION_DELAY_BLOCKS: blocks,
        CAPABILITIES: {
            price: capability, cross_chain: capability, oracle_publish: capability,
            attestation: capability, full_node: { MIN_STAKE: amount }
        }
    }
};

function isObject(value) {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
}

function validate(value, schema, path) {
    if (!isObject(value)) throw new Error('Invalid config blob object at ' + path);
    for (const key of Object.keys(value)) {
        if (!Object.hasOwn(schema, key)) throw new Error('Unknown config blob key at ' + path);
        const rule = schema[key];
        if (typeof rule === 'function') {
            if (!rule(value[key])) throw new Error('Invalid config blob value at ' + path + '.' + key);
        } else {
            validate(value[key], rule, path + '.' + key);
        }
    }
}

function serializeBlob(param, value) {
    if (typeof value === 'string' && value.length > MAX_LENGTH) {
        throw new Error('Config value for ' + param + ' exceeds max length of 1024 chars');
    }
    const parsed = typeof value === 'string' ? JSON.parse(value) : value;
    validate(parsed, schemas[param], param);
    const serialized = typeof value === 'string' ? value : JSON.stringify(parsed);
    if (serialized.length > MAX_LENGTH) {
        throw new Error('Config value for ' + param + ' exceeds max length of 1024 chars');
    }
    return serialized;
}

function schemaActive(network, height = 0) {
    if (!network) return true;
    const table = gateRegistry.get(GATE);
    if (!Object.hasOwn(table, network)) return true;
    if (table[network] === 0) return true;
    return gateRegistry.activeAt(GATE, network, null, height == null ? 0 : height, null);
}

function validateConfigBlobs(config, network, height = 0, ingress = false) {
    if (!ingress && !schemaActive(network, height)) return;
    if (!isObject(config)) throw new Error('Config must be a non-null object');
    for (const coin of Object.values(config)) {
        if (!isObject(coin)) continue;
        for (const modules of Object.values(coin)) {
            if (!isObject(modules)) continue;
            for (const params of Object.values(modules)) {
                if (!isObject(params)) continue;
                for (const param of JSON_BLOB_PARAMS) {
                    if (!(param in params)) continue;
                    if (!Object.hasOwn(params, param)) throw new Error('Inherited config blob parameter');
                    serializeBlob(param, params[param]);
                }
            }
        }
    }
}

module.exports = { serializeBlob, validateConfigBlobs, schemaActive };
