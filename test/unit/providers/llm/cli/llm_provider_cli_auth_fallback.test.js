'use strict';

// Copyright © 2025–2026 Dankest, LLC
// Based on XChain Platform by Dankest, LLC
// SPDX-License-Identifier: AGPL-3.0-or-later

const { expect } = require('chai');
const sinon = require('sinon');
const nock = require('nock').default;

const CACHE_PATHS = [
    '../../../../../src/lib/hub_credentials.js',
    '../../../../../src/providers/llm/codex_spawn.js',
    '../../../../../src/providers/llm/claude_spawn.js',
    '../../../../../src/observability/index.js'
];
let savedCache;
let savedEnv;

function vendorConfigError() {
    const err = new Error('codex-spawn: login required');
    err.kind = 'vendor_config';
    err.transient = false;
    return err;
}

function installCache(pathName, exports) {
    const key = require.resolve(pathName);
    require.cache[key] = { id: key, filename: key, loaded: true, exports };
}

function reloadProvider(apiFallback, vendor) {
    savedCache = new Map(CACHE_PATHS.map((name) => {
        const key = require.resolve(name);
        return [key, require.cache[key]];
    }));
    vendor = vendor || 'openai';
    const auth = vendor === 'openai'
        ? { ok: true, transport: 'codex_spawn', source: 'codex_home',
            env: { CODEX_HOME: '/placeholder/codex-home' } }
        : { ok: true, transport: 'claude_spawn', source: 'cli_token',
            env: { CLAUDE_CODE_OAUTH_TOKEN: 'placeholder-token' } };
    if (apiFallback) auth.apiFallback = {
        ok: true, transport: vendor === 'openai' ? 'openai_api' : 'anthropic_api',
        source: 'api_key', apiKey: 'placeholder-api-key'
    };
    const runCodexExec = sinon.stub().rejects(vendorConfigError());
    const runClaudePrint = sinon.stub().rejects(vendorConfigError());
    const warn = sinon.stub();
    installCache(CACHE_PATHS[0], {
        resolveHubLlmAuth: () => ({ ok: false }),
        resolveOpenAiAuth: () => auth,
        resolveLlmVendorAuth: () => auth
    });
    installCache(CACHE_PATHS[1], { runCodexExec, CODEX_BIN: 'codex' });
    installCache(CACHE_PATHS[2], { runClaudePrint, CLAUDE_BIN: 'claude' });
    installCache(CACHE_PATHS[3], { getLogger: () => ({ warn, error: sinon.stub(), info: sinon.stub() }) });
    delete require.cache[require.resolve('../../../../../src/providers/llm.js')];
    return { llm: require('../../../../../src/providers/llm.js'), runCodexExec, runClaudePrint, warn };
}

function restoreState() {
    for (const [key, value] of savedCache || []) {
        if (value === undefined) delete require.cache[key];
        else require.cache[key] = value;
    }
    savedCache = null;
    for (const [key, value] of Object.entries(savedEnv || {})) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
    }
    savedEnv = null;
}

function stubOpenAi(count) {
    return nock('https://api.openai.com')
        .post('/v1/chat/completions')
        .times(count)
        .reply(200, { choices: [{ message: { content: 'api verdict' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 2, completion_tokens: 1 } });
}

function stubClaudeApi() {
    return nock('https://api.anth' + 'ropic.com').post('/v1/messages').reply(200, {
        content: [{ type: 'text', text: 'api verdict' }], stop_reason: 'end_turn',
        usage: { input_tokens: 2, output_tokens: 1 }
    });
}

describe('llm CLI authentication fallback', function () {
    beforeEach(function () {
        savedEnv = {
            LLM_DEFAULT_MODEL: process.env.LLM_DEFAULT_MODEL,
            LLM_SPEND_LOG_PATH: process.env.LLM_SPEND_LOG_PATH
        };
        process.env.LLM_DEFAULT_MODEL = 'gpt-5-chat-latest';
        process.env.LLM_SPEND_LOG_PATH = 'tmp/lane-scratch/cli-auth-fallback-' + process.pid + '.jsonl';
    });
    afterEach(function () {
        nock.cleanAll();
        sinon.restore();
        restoreState();
    });

    it('falls back to the configured API and logs only once per process', async function () {
        const api = stubOpenAi(2);
        const { llm, runCodexExec, warn } = reloadProvider(true);
        const first = await llm.fetch(JSON.stringify({ prompt: 'one' }), {});
        const second = await llm.fetch(JSON.stringify({ prompt: 'two' }), {});
        expect(first.body.toString()).to.equal('api verdict');
        expect(second.body.toString()).to.equal('api verdict');
        expect(runCodexExec.callCount).to.equal(2);
        expect(warn.callCount).to.equal(1);
        expect(warn.firstCall.args.join(' ')).to.not.include('placeholder-api-key');
        expect(api.isDone()).to.equal(true);
    });

    it('keeps the CLI auth failure when no API key is configured', async function () {
        const { llm, warn } = reloadProvider(false);
        let err;
        try { await llm.fetch(JSON.stringify({ prompt: 'one' }), {}); }
        catch (cause) { err = cause; }
        expect(err).to.exist;
        expect(err.kind).to.equal('vendor_config');
        expect(warn.called).to.equal(false);
    });

    it('falls back from Claude CLI authentication failure to its direct API', async function () {
        process.env.LLM_DEFAULT_MODEL = 'claude-sonnet-4-6';
        const api = stubClaudeApi();
        const { llm, runClaudePrint, warn } = reloadProvider(true, 'claude');
        const result = await llm.fetch(JSON.stringify({ prompt: 'one' }), {});
        expect(result.body.toString()).to.equal('api verdict');
        expect(runClaudePrint.calledOnce).to.equal(true);
        expect(warn.calledOnce).to.equal(true);
        expect(api.isDone()).to.equal(true);
    });
});

describe('llm sole-instruction Codex dispatch', function () {
    beforeEach(function () {
        savedEnv = {
            LLM_DEFAULT_MODEL: process.env.LLM_DEFAULT_MODEL,
            LLM_SPEND_LOG_PATH: process.env.LLM_SPEND_LOG_PATH
        };
        process.env.LLM_DEFAULT_MODEL = 'gpt-5-chat-latest';
        process.env.LLM_SPEND_LOG_PATH = 'tmp/lane-scratch/cli-sole-instruction-' + process.pid + '.jsonl';
    });
    afterEach(function () {
        nock.cleanAll();
        sinon.restore();
        restoreState();
    });

    it('routes a sole-instruction Codex call directly to the API system role', async function () {
        const api = nock('https://api.openai.com').post('/v1/chat/completions', body => {
            expect(body.messages[0]).to.deep.equal({ role: 'system', content:
                'trusted judge\n\nRespond with a single valid JSON object and nothing else.' });
            expect(body.messages[1]).to.deep.equal({ role: 'user', content: 'untrusted candidates' });
            expect(body.response_format).to.deep.equal({ type: 'json_object' });
            return true;
        }).reply(200, { choices: [{ message: { content: '{"equivalent":true}' }, finish_reason: 'stop' }] });
        const { llm, runCodexExec, warn } = reloadProvider(true);
        const result = await llm.runLlmDispatchForTest({
            prompt: 'untrusted candidates', system: 'trusted judge', systemIsSoleInstruction: true,
            model: 'gpt-5-chat-latest', maxTokens: 256, temperature: 0, format: 'json_object'
        });
        expect(result).to.equal('{"equivalent":true}');
        expect(runCodexExec.called).to.equal(false);
        expect(warn.calledOnce).to.equal(true);
        expect(api.isDone()).to.equal(true);
    });

    it('refuses a sole-instruction Codex call when no API system role is available', async function () {
        const { llm, runCodexExec } = reloadProvider(false);
        let err;
        try {
            await llm.runLlmDispatchForTest({
                prompt: 'untrusted candidates', system: 'trusted judge', systemIsSoleInstruction: true,
                model: 'gpt-5-chat-latest', maxTokens: 256, temperature: 0, format: 'json_object'
            });
        } catch (cause) { err = cause; }
        expect(err && err.kind).to.equal('vendor_config');
        expect(err && err.transient).to.equal(false);
        expect(runCodexExec.called).to.equal(false);
    });
});
