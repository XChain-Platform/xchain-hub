/*********************************************************************
 *
 * Copyright © 2025–2026 Dankest, LLC
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Codex CLI transport for the LLM attestation provider.
 *
 ********************************************************************/

'use strict';

const { spawn } = require('child_process');
const os = require('os');
const { resolveOpenAiAuth } = require('../../lib/hub_credentials');
const { closeOutcome } = require('./cli_outcome');
const { buildSpawnEnv } = require('./spawn_env');
const hubConfig = require('../../config');

const CODEX_BIN = hubConfig.CODEX_BIN || 'codex';
const CODEX_AUTH_ENV_KEYS = ['CODEX_HOME'];

function childEnv(authEnv) {
    return buildSpawnEnv(hubConfig.env(), authEnv, CODEX_AUTH_ENV_KEYS);
}

function promptInput(prompt, systemPrompt) {
    if (!systemPrompt) return prompt;
    return 'System instructions:\n' + systemPrompt + '\n\nUser prompt:\n' + prompt;
}

function cliArgs(model) {
    return ['exec', '--json', '--model', model, '--sandbox', 'read-only',
        '--skip-git-repo-check', '-'];
}

function parseJsonLines(stdout, model) {
    const events = [];
    for (const line of stdout.split(/\r?\n/)) {
        if (!line.trim()) continue;
        try { events.push(JSON.parse(line)); }
        catch { return null; }
    }
    const messages = events.filter((event) => event && event.type === 'item.completed' &&
        event.item && event.item.type === 'agent_message' && typeof event.item.text === 'string');
    const completed = events.findLast((event) => event && event.type === 'turn.completed');
    const usage = completed && completed.usage ? completed.usage : {};
    const result = messages.length ? messages[messages.length - 1].item.text : '';
    return { result, is_error: false, subtype: 'success', usage,
        modelUsage: { [model]: { inputTokens: usage.input_tokens || 0,
            outputTokens: usage.output_tokens || 0 } } };
}

function settleClose(code, stdout, stderr, model, resolve, reject) {
    const parsed = code === 0 ? parseJsonLines(stdout, model) : null;
    const normalized = parsed ? JSON.stringify(parsed) : stdout;
    const outcome = closeOutcome(code, normalized, stderr, 'codex-spawn');
    if (outcome.transient !== undefined) {
        const err = new Error(outcome.message);
        err.transient = outcome.transient;
        if (outcome.kind) err.kind = outcome.kind;
        reject(err);
        return;
    }
    resolve({ result: outcome.result, json: outcome.json, stderr });
}

function makeTerminator(child) {
    let escalation;
    let terminating = false;
    const clear = () => { if (escalation) clearTimeout(escalation); escalation = null; };
    const terminate = () => {
        if (terminating) return;
        terminating = true;
        try { child.kill('SIGTERM'); } catch {}
        escalation = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} }, 2000);
        if (escalation.unref) escalation.unref();
    };
    return { clear, terminate };
}

function runCli(args, input, cwd, auth, timeoutMs, model) {
    return new Promise((resolve, reject) => {
        let settled = false;
        const finish = (fn, value) => { if (!settled) { settled = true; fn(value); } };
        const stdout = [];
        const stderr = [];
        const child = spawn(CODEX_BIN, args, { cwd, stdio: ['pipe', 'pipe', 'pipe'],
            env: childEnv(auth.env) });
        const { clear, terminate } = makeTerminator(child);
        const timer = setTimeout(() => {
            terminate();
            const err = new Error('codex-spawn: timeout after ' + timeoutMs + 'ms');
            err.transient = true;
            finish(reject, err);
        }, timeoutMs);
        child.stdout.on('data', (chunk) => stdout.push(chunk));
        child.stderr.on('data', (chunk) => stderr.push(chunk));
        child.once('exit', clear);
        child.stdin.on('error', (cause) => {
            clearTimeout(timer); terminate();
            const err = new Error('codex-spawn: stdin error: ' + cause.message);
            err.transient = true; finish(reject, err);
        });
        child.on('error', (cause) => {
            clearTimeout(timer);
            const err = new Error('codex-spawn: spawn error: ' + cause.message);
            err.transient = true;
            finish(reject, err);
        });
        child.on('close', (code) => {
            clearTimeout(timer); clear();
            settleClose(code, Buffer.concat(stdout).toString('utf8'),
                Buffer.concat(stderr).toString('utf8'), model,
                (value) => finish(resolve, value), (err) => finish(reject, err));
        });
        try { child.stdin.write(input); child.stdin.end(); }
        catch (cause) { clearTimeout(timer); terminate();
            const err = new Error('codex-spawn: stdin write failed: ' + cause.message);
            err.transient = true; finish(reject, err); }
    });
}

async function runCodexExec(opts) {
    const prompt = opts && opts.prompt;
    const model = opts && opts.model;
    if (!prompt || typeof prompt !== 'string') throw new Error('codex-spawn: prompt (string) required');
    if (!model || typeof model !== 'string') throw new Error('codex-spawn: model (string) required');
    const auth = (opts && opts.auth) || resolveOpenAiAuth(opts && opts.authCtx);
    if (!auth.ok) throw new Error('codex-spawn: ' + (auth.detail || auth.reason || 'no credentials'));
    if (auth.transport !== 'codex_spawn')
        throw new Error('codex-spawn: transport is ' + auth.transport + '; direct-API path should not call spawn');
    const timeoutMs = (opts && opts.timeoutMs) || 60000;
    return await runCli(cliArgs(model), promptInput(prompt, opts && opts.systemPrompt),
        (opts && opts.cwd) || os.tmpdir(), auth, timeoutMs, model);
}

module.exports = { runCodexExec, CODEX_BIN };
