/*********************************************************************
 *
 * Copyright © 2025–2026 Dankest, LLC
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Minimal environment builder for tool-capable provider CLIs.
 *
 ********************************************************************/

'use strict';

const RUNTIME_ENV_KEYS = [
    'PATH',
    'HOME',
    'TMPDIR',
    'LANG',
    'LANGUAGE',
    'LC_ALL',
    'LC_CTYPE'
];

function copyPresent(target, source, keys) {
    for (const key of keys) {
        if (source && source[key] !== undefined) target[key] = source[key];
    }
}

function buildSpawnEnv(ambient, authEnv, authKeys) {
    const env = {};
    copyPresent(env, ambient, RUNTIME_ENV_KEYS);
    copyPresent(env, authEnv, authKeys);
    return env;
}

module.exports = { buildSpawnEnv };
