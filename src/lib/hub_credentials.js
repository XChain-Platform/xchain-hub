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
 * hub-credentials.js: Resolves vendor auth for the LLM attestation provider.
 *
 * Claude models support the Claude CLI and direct API. OpenAI supports Codex
 * CLI and direct API. HUB_LLM_AUTH_PREFERENCE can put every configured API or
 * CLI candidate first; when unset, the legacy Claude order below is unchanged.
 *
 *   1. `claude_spawn`: shell out to the `claude` CLI binary with auth
 *      inherited from a CLAUDE_CONFIG_DIR populated by `claude login`,
 *      or from a CLAUDE_CODE_OAUTH_TOKEN env var. The CONFIG_DIR path is
 *      preferred because its `.credentials.json` carries a refresh token
 *      that the CLI auto-renews on every spawn, so it never needs rotation
 *      unless the operator logs out.
 *
 *   2. `anthropic_api`: direct HTTPS to api.anthropic.com using
 *      ANTHROPIC_API_KEY. The original path; kept for operators who
 *      prefer pay-per-token API billing over a Claude Code subscription.
 *
 * Resolution order (first match wins):
 *   1. HUB_CLAUDE_CONFIG_DIR    (hub-scoped, deliberately set for the hub)
 *   2. HUB_CLAUDE_CODE_OAUTH_TOKEN  (hub-scoped token; paired with the hub's own dir)
 *   3. HUB_ANTHROPIC_API_KEY   (hub-scoped API key; direct API mode)
 *   4. CLAUDE_CONFIG_DIR        (standard CLI env, ambient)
 *   5. CLAUDE_CODE_OAUTH_TOKEN  (standard CLI env, ambient)
 *   6. ANTHROPIC_API_KEY        (ambient API key; direct API mode)
 *   7. Default ~/.claude-xchain if it's been pre-populated by
 *      `CLAUDE_CONFIG_DIR=~/.claude-xchain claude login`
 *      (HUB_CLAUDE_DEFAULT_CONFIG_DIR overrides the default dir path;
 *      point it at a nonexistent dir to disable this fallback, e.g. for
 *      hermetic tests on a host that has a populated ~/.claude-xchain)
 *
 * Every HUB_-scoped credential outranks every ambient one, so a shell's own
 * `claude login` or OAuth token never switches a hub that was given an API key
 * onto the CLI transport and the operator's subscription. Inside each scope a
 * populated config dir, then an OAuth token, still beats an API key.
 *
 * The `checkConfigDir` gate ensures empty, stale or logged-out dir values
 * fall through cleanly to the next candidate: it reads `.credentials.json`
 * and requires a non-empty access or refresh token, so a dir that merely
 * exists never masks a credential that would actually serve the round.
 * Token-only paths get paired with an isolated dir that is the hub's own,
 * so the spawned CLI writes its state there instead of into the host
 * operator's ambient `~/.claude`.
 *
 ********************************************************************/

'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const hubConfig = require('../config');

const DEFAULT_HUB_CLAUDE_CONFIG_DIR = path.join(os.homedir(), '.claude-xchain');
const DEFAULT_CODEX_HOME = path.join(os.homedir(), '.codex');

function trim(v) { return (v == null) ? '' : String(v).trim(); }

// A real `.credentials.json` is a few hundred bytes. Anything past this is not
// a credentials file, and reading it into memory to prove that is not worth it.
const MAX_CREDENTIALS_BYTES = 256 * 1024;

// The CLI writes its OAuth material under a `claudeAiOauth` envelope; older and
// hand-assembled files put the same fields at the top level, so both shapes count.
// A refresh token alone is enough: the CLI redeems it for an access token on the
// next spawn.
function hasUsableToken(parsed) {
    if (!parsed || typeof parsed !== 'object') return false;
    const envelopes = [parsed];
    if (parsed.claudeAiOauth && typeof parsed.claudeAiOauth === 'object') envelopes.push(parsed.claudeAiOauth);
    return envelopes.some((e) => trim(e.accessToken) !== '' || trim(e.refreshToken) !== '');
}

// A config dir counts as authenticated only when its `.credentials.json` actually
// carries a token. Existence alone is not authority: `claude logout` and a bare
// `claude` run both leave a dir (settings, logs, state, and a token-less
// credentials file) behind, and without this check that husk outranks the later
// OAuth-token and API-key candidates. healthCheck then reports the transport
// ready while paid calls spawn an unauthenticated CLI and map to provider_error,
// instead of falling through to the credential that would serve the round.
//
// Token values are never returned or logged from here; the answer is a boolean.
function checkConfigDir(dirPath) {
    try {
        if (!fs.statSync(dirPath).isDirectory()) return false;
        const credPath = path.join(dirPath, '.credentials.json');
        const credStat = fs.statSync(credPath);
        if (!credStat.isFile() || credStat.size === 0 || credStat.size > MAX_CREDENTIALS_BYTES) return false;
        return hasUsableToken(JSON.parse(fs.readFileSync(credPath, 'utf8')));
    } catch { return false; }
}

// The isolated dir is the hub's own CLAUDE_CONFIG_DIR for token-based spawns: it
// keeps the CLI's state writes out of the host operator's ambient `~/.claude`
// and gives the spawn a directory it is allowed to write. It is not a precedence
// trick; a spawn's CLAUDE_CODE_OAUTH_TOKEN is honoured whatever the dir holds.
function ensureIsolatedDir(dirPath) {
    try { fs.mkdirSync(dirPath, { recursive: true, mode: 0o700 }); }
    catch { /* non-fatal: CLI creates it if absent or fails cleanly */ }
}

function authPreference(envSource) {
    const value = trim(envSource.HUB_LLM_AUTH_PREFERENCE);
    if (value === '' || value === 'api' || value === 'cli') return value;
    throw new Error('HUB_LLM_AUTH_PREFERENCE must be "api" or "cli"; received "' +
        trim(envSource.HUB_LLM_AUTH_PREFERENCE) + '"');
}

function apiAuth(transport, hubKey, key) {
    if (hubKey) return { ok: true, transport, source: 'hub_api_key', apiKey: hubKey };
    if (key) return { ok: true, transport, source: 'api_key', apiKey: key };
    return null;
}

function withApiFallback(auth, fallback) {
    if (!auth || !fallback || !/_spawn$/.test(auth.transport)) return auth;
    return { ...auth, apiFallback: fallback };
}

function hubClaudeCli(envSource, defaultDir) {
    const dir = trim(envSource.HUB_CLAUDE_CONFIG_DIR);
    if (dir && checkConfigDir(dir))
        return { ok: true, transport: 'claude_spawn', source: 'hub_config_dir', env: { CLAUDE_CONFIG_DIR: dir } };
    const token = trim(envSource.HUB_CLAUDE_CODE_OAUTH_TOKEN);
    if (!token) return null;
    const isolatedDir = dir || defaultDir;
    ensureIsolatedDir(isolatedDir);
    return { ok: true, transport: 'claude_spawn', source: 'hub_token',
        env: { CLAUDE_CODE_OAUTH_TOKEN: token, CLAUDE_CONFIG_DIR: isolatedDir } };
}

function ambientClaudeCli(envSource, defaultDir) {
    const dir = trim(envSource.CLAUDE_CONFIG_DIR);
    if (dir && checkConfigDir(dir))
        return { ok: true, transport: 'claude_spawn', source: 'cli_config_dir', env: { CLAUDE_CONFIG_DIR: dir } };
    const token = trim(envSource.CLAUDE_CODE_OAUTH_TOKEN);
    if (!token) return null;
    const isolatedDir = trim(envSource.HUB_CLAUDE_CONFIG_DIR) || dir || defaultDir;
    ensureIsolatedDir(isolatedDir);
    return { ok: true, transport: 'claude_spawn', source: 'cli_token',
        env: { CLAUDE_CODE_OAUTH_TOKEN: token, CLAUDE_CONFIG_DIR: isolatedDir } };
}

function defaultClaudeCli(defaultDir) {
    if (!checkConfigDir(defaultDir)) return null;
    return { ok: true, transport: 'claude_spawn', source: 'default_config_dir',
        env: { CLAUDE_CONFIG_DIR: defaultDir } };
}

function firstAuth(factories) {
    for (const make of factories) {
        const auth = make();
        if (auth) return auth;
    }
    return null;
}

// Resolve credentials for the LLM provider. Returns one of:
//   { ok: true,  transport: 'claude_spawn',  source, env: {...} }
//   { ok: true,  transport: 'anthropic_api', source: 'api_key', apiKey }
//   { ok: false, reason, detail }
//
// `ctx` (optional) seams in test overrides:
//   ctx.env              : env source (defaults to the live process environment)
//   ctx.defaultConfigDir : pin the "default isolated dir" (hermetic tests)
function resolveHubLlmAuth(ctx) {
    const envSource = hubConfig.env(ctx && ctx.env);
    const defaultDir = trim(envSource.HUB_CLAUDE_DEFAULT_CONFIG_DIR)
        || trim(ctx && ctx.defaultConfigDir) || DEFAULT_HUB_CLAUDE_CONFIG_DIR;
    const hubApiKey = trim(envSource.HUB_ANTHROPIC_API_KEY);
    const apiKey   = trim(envSource.ANTHROPIC_API_KEY);
    const preference = authPreference(envSource);
    const api = apiAuth('anthropic_api', hubApiKey, apiKey);
    const hubCli = () => hubClaudeCli(envSource, defaultDir);
    const ambientCli = () => ambientClaudeCli(envSource, defaultDir);
    const defaultCli = () => defaultClaudeCli(defaultDir);
    let auth;
    if (preference === 'api') auth = firstAuth([() => api, hubCli, ambientCli, defaultCli]);
    else if (preference === 'cli') auth = firstAuth([hubCli, ambientCli, defaultCli, () => api]);
    else {
        const hubApi = apiAuth('anthropic_api', hubApiKey, '');
        const ambientApi = apiAuth('anthropic_api', '', apiKey);
        auth = firstAuth([hubCli, () => hubApi, ambientCli, () => ambientApi, defaultCli]);
    }
    if (auth) return withApiFallback(auth, api);

    return {
        ok: false,
        transport: null,
        source: null,
        reason: 'no_credential_configured',
        detail: 'Set HUB_CLAUDE_CONFIG_DIR (preferred: run `CLAUDE_CONFIG_DIR=<dir> claude login` first; ' +
                'the resulting credentials.json carries a refresh token and self-renews) ' +
                'or HUB_CLAUDE_CODE_OAUTH_TOKEN (`claude setup-token`, one-year TTL, no self-renewal) ' +
                'or HUB_ANTHROPIC_API_KEY / ANTHROPIC_API_KEY (direct API).'
    };
}

function checkCodexHome(home) {
    try {
        if (!fs.statSync(home).isDirectory()) return false;
        const stat = fs.statSync(path.join(home, 'auth.json'));
        return stat.isFile() && stat.size > 0 && stat.size <= MAX_CREDENTIALS_BYTES;
    } catch { return false; }
}

function codexAuth(home, source) {
    if (!home || !checkCodexHome(home)) return null;
    return { ok: true, transport: 'codex_spawn', source, env: { CODEX_HOME: home } };
}

// Resolve OpenAI credentials for direct API or a local Codex login.
function resolveOpenAiAuth(ctx) {
    const envSource = hubConfig.env(ctx && ctx.env);
    const hubKey = trim(envSource.HUB_OPENAI_API_KEY);
    const key    = trim(envSource.OPENAI_API_KEY);
    const defaultHome = trim(envSource.HUB_CODEX_DEFAULT_HOME)
        || trim(ctx && ctx.defaultCodexHome) || DEFAULT_CODEX_HOME;
    const preference = authPreference(envSource);
    const api = apiAuth('openai_api', hubKey, key);
    const hubCli = () => codexAuth(trim(envSource.HUB_CODEX_HOME), 'hub_codex_home');
    const ambientCli = () => codexAuth(trim(envSource.CODEX_HOME), 'codex_home');
    const defaultCli = () => codexAuth(defaultHome, 'default_codex_home');
    let auth;
    if (preference === 'api') auth = firstAuth([() => api, hubCli, ambientCli, defaultCli]);
    else if (preference === 'cli') auth = firstAuth([hubCli, ambientCli, defaultCli, () => api]);
    else auth = firstAuth([() => api, hubCli, ambientCli, defaultCli]);
    if (auth) return withApiFallback(auth, api);
    return {
        ok: false,
        transport: null,
        source: null,
        reason: 'no_credential_configured',
        detail: 'Run `codex login` and set HUB_CODEX_HOME / CODEX_HOME, or set ' +
                'HUB_OPENAI_API_KEY / OPENAI_API_KEY to serve OpenAI-vendor models.'
    };
}

// Vendor-keyed dispatch used by providers/llm.js. `vendor` is the value
// inferred from the model id (see llm.js vendorOfModel).
function resolveLlmVendorAuth(vendor, ctx) {
    switch (String(vendor || '')) {
        case 'anthropic': return resolveHubLlmAuth(ctx);
        case 'openai':    return resolveOpenAiAuth(ctx);
        default:
            return { ok: false, transport: null, source: null,
                     reason: 'unknown_vendor', detail: 'No credential resolver for vendor "' + vendor + '"' };
    }
}

module.exports = {
    resolveHubLlmAuth,
    resolveOpenAiAuth,
    resolveLlmVendorAuth,
    DEFAULT_HUB_CLAUDE_CONFIG_DIR,
    DEFAULT_CODEX_HOME
};
