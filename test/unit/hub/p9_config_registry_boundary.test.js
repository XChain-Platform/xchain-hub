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

const assert = require('node:assert/strict');
const fs = require('node:fs');
const Module = require('node:module');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..', '..', '..');
const CONFIGS_PATH = path.join(ROOT, 'src', 'db', 'configs.js');
const PARAMS_PATH = path.join(ROOT, 'src', 'hub', 'config_params.js');
const MARKER_KEY = 'p9_registry_polluted';
const MARKER_VALUE = 'hostile-value';

function loadSource(sourcePath, canonicalPath) {
    const loaded = new Module(canonicalPath, module);
    loaded.filename = canonicalPath;
    loaded.paths = Module._nodeModulePaths(path.dirname(canonicalPath));
    loaded._compile(fs.readFileSync(sourcePath, 'utf8'), canonicalPath);
    return loaded.exports;
}

function hostileRows() {
    return [
        { coin: '__proto__', network: MARKER_KEY, module: 'service', param_name: 'host', param_value: MARKER_VALUE, watermark: 0 },
        { coin: 'bitcoin', network: '__proto__', module: MARKER_KEY, param_name: 'host', param_value: MARKER_VALUE, watermark: 0 },
        { coin: 'bitcoin', network: 'regtest', module: 'service', param_name: '__proto__', param_value: MARKER_VALUE, watermark: 0 }
    ];
}

function hostileTree() {
    return JSON.parse('{"__proto__":{"regtest":{"service":{"host":"bad"}}},"bitcoin":{"constructor":{"prototype":{"host":"bad"}}}}');
}

function invocations() {
    const target = {};
    return [
        [target, `__proto__.${MARKER_KEY}`, MARKER_VALUE],
        [target, ['__proto__', MARKER_KEY], MARKER_VALUE],
        [`__proto__.${MARKER_KEY}`, MARKER_VALUE],
        [hostileTree()]
    ];
}

async function callIgnoringRejection(fn, receiver, args) {
    try {
        await Reflect.apply(fn, receiver, args);
    } catch (_) {
    }
}

function clearMarker(ConfigParams) {
    Reflect.deleteProperty(Object.prototype, MARKER_KEY);
    Reflect.deleteProperty(ConfigParams.prototype, MARKER_KEY);
}

function assertClean(member, ConfigParams) {
    assert.equal(Object.prototype[MARKER_KEY], undefined, `${member} polluted Object.prototype`);
    assert.equal(ConfigParams.prototype[MARKER_KEY], undefined, `${member} polluted ConfigParams.prototype`);
}

describe('Pattern 9 config production registries', function () {
    const configs = loadSource(process.env.P9_CONFIGS_SOURCE || CONFIGS_PATH, CONFIGS_PATH);
    const ConfigParams = process.env.P9_CONFIG_PARAMS_MODULE
        ? require(path.resolve(process.env.P9_CONFIG_PARAMS_MODULE))
        : loadSource(process.env.P9_CONFIG_PARAMS_SOURCE || PARAMS_PATH, PARAMS_PATH);

    afterEach(function () {
        clearMarker(ConfigParams);
    });

    it('drives every exported config mixin member with hostile rows and paths', async function () {
        const members = Object.entries(configs).filter(([, value]) => typeof value === 'function');
        assert.ok(members.length >= 10, 'config mixin registry is unexpectedly empty');
        const receiver = Object.assign({}, configs, { doQuery: async () => hostileRows() });
        for (const [name, fn] of members) {
            for (const args of invocations()) await callIgnoringRejection(fn, receiver, args);
            assertClean(name, ConfigParams);
        }
    });

    it('drives every ConfigParams prototype member with hostile trees and paths', async function () {
        const names = Object.getOwnPropertyNames(ConfigParams.prototype)
            .filter((name) => name !== 'constructor' && typeof ConfigParams.prototype[name] === 'function');
        assert.ok(names.length >= 5, 'ConfigParams prototype registry is unexpectedly empty');
        for (const name of names) {
            const instance = new ConfigParams();
            instance.db = {
                setParams: async () => {}, getAllConfigs: async () => hostileTree(),
                getConfigWatermark: async () => 0, getLastSeq: async () => 0
            };
            instance.config = {};
            for (const args of invocations()) await callIgnoringRejection(instance[name], instance, args);
            assertClean(name, ConfigParams);
        }
    });
});
