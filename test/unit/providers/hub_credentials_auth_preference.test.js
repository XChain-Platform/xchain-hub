'use strict';

// Copyright © 2025–2026 Dankest, LLC
// Based on XChain Platform by Dankest, LLC
// SPDX-License-Identifier: AGPL-3.0-or-later

const { expect } = require('chai');
const fs = require('fs');
const path = require('path');
const {
    resolveHubLlmAuth,
    resolveOpenAiAuth
} = require('../../../src/lib/hub_credentials');

const SCRATCH = path.resolve(__dirname, '../../../tmp/lane-scratch');
let nextDir = 0;

function freshDir(label) {
    const dir = path.join(SCRATCH, 'hub-auth-' + process.pid + '-' + (++nextDir) + '-' + label);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
}

function claudeHome() {
    const dir = freshDir('claude');
    fs.writeFileSync(path.join(dir, '.credentials.json'), JSON.stringify({
        claudeAiOauth: { refreshToken: 'placeholder-refresh' }
    }));
    return dir;
}

function codexHome() {
    const dir = freshDir('codex');
    fs.writeFileSync(path.join(dir, 'auth.json'), '{"placeholder":true}');
    return dir;
}

function claudeAuth(env) {
    return resolveHubLlmAuth({
        env,
        defaultConfigDir: freshDir('empty-claude')
    });
}

function openai(env) {
    return resolveOpenAiAuth({
        env,
        defaultCodexHome: freshDir('empty-codex')
    });
}

describe('hub LLM auth transport preference', function () {
    it('resolves Claude CLI and direct API credentials', function () {
        expect(claudeAuth({ HUB_CLAUDE_CONFIG_DIR: claudeHome() }).transport)
            .to.equal('claude_spawn');
        expect(claudeAuth({ HUB_ANTHROPIC_API_KEY: 'placeholder-key' }).transport)
            .to.equal('anthropic_api');
    });

    it('resolves Codex CLI and OpenAI API credentials', function () {
        expect(openai({ HUB_CODEX_HOME: codexHome() }).transport)
            .to.equal('codex_spawn');
        expect(openai({ HUB_OPENAI_API_KEY: 'placeholder-key' }).transport)
            .to.equal('openai_api');
    });

    it('preference api chooses direct APIs for both vendors', function () {
        const pref = { HUB_LLM_AUTH_PREFERENCE: 'api' };
        expect(claudeAuth({ ...pref, HUB_CLAUDE_CONFIG_DIR: claudeHome(),
            HUB_ANTHROPIC_API_KEY: 'placeholder-key' }).transport).to.equal('anthropic_api');
        expect(openai({ ...pref, HUB_CODEX_HOME: codexHome(),
            HUB_OPENAI_API_KEY: 'placeholder-key' }).transport).to.equal('openai_api');
    });

    it('preference cli chooses local CLIs for both vendors', function () {
        const pref = { HUB_LLM_AUTH_PREFERENCE: 'cli' };
        expect(claudeAuth({ ...pref, HUB_CLAUDE_CONFIG_DIR: claudeHome(),
            HUB_ANTHROPIC_API_KEY: 'placeholder-key' }).transport).to.equal('claude_spawn');
        expect(openai({ ...pref, HUB_CODEX_HOME: codexHome(),
            HUB_OPENAI_API_KEY: 'placeholder-key' }).transport).to.equal('codex_spawn');
    });

    it('unset preference preserves the existing Claude order', function () {
        const ambientCli = claudeHome();
        expect(claudeAuth({ HUB_ANTHROPIC_API_KEY: 'hub-key',
            CLAUDE_CONFIG_DIR: ambientCli }).source).to.equal('hub_api_key');
        expect(claudeAuth({ CLAUDE_CONFIG_DIR: ambientCli,
            ANTHROPIC_API_KEY: 'ambient-key' }).transport).to.equal('claude_spawn');
    });

    it('unset preference preserves the existing OpenAI API path', function () {
        expect(openai({ HUB_CODEX_HOME: codexHome(),
            OPENAI_API_KEY: 'ambient-key' }).transport).to.equal('openai_api');
    });

    it('rejects an unknown preference with an actionable error', function () {
        expect(() => claudeAuth({ HUB_LLM_AUTH_PREFERENCE: 'automatic' }))
            .to.throw(/HUB_LLM_AUTH_PREFERENCE.*api.*cli/);
    });
});
