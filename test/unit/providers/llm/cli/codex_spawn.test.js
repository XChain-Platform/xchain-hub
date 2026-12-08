'use strict';

// Copyright © 2025–2026 Dankest, LLC
// Based on XChain Platform by Dankest, LLC
// SPDX-License-Identifier: AGPL-3.0-or-later

const { expect } = require('chai');
const sinon = require('sinon');
const proxyquire = require('proxyquire');
const EventEmitter = require('events');

function fakeChild(opts) {
    const child = new EventEmitter();
    child.stdin = new EventEmitter();
    child.stdin.write = sinon.stub();
    child.stdin.end = sinon.stub();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = sinon.stub();
    setImmediate(() => {
        if (opts.stdinError) {
            child.stdin.emit('error', new Error('write EPIPE'));
            return;
        }
        if (opts.noClose) return;
        if (opts.stdout) child.stdout.emit('data', Buffer.from(opts.stdout));
        if (opts.stderr) child.stderr.emit('data', Buffer.from(opts.stderr));
        child.emit('close', opts.code === undefined ? 0 : opts.code);
    });
    return child;
}

function successJsonl(text) {
    return [
        JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text } }),
        JSON.stringify({ type: 'turn.completed', usage: {
            input_tokens: 11, cached_input_tokens: 3, output_tokens: 7
        } })
    ].join('\n') + '\n';
}

function loadCodex(opts) {
    const spawn = sinon.stub().returns(fakeChild(opts || {}));
    const auth = {
        ok: true,
        transport: 'codex_spawn',
        env: { CODEX_HOME: '/placeholder/codex-home' }
    };
    const mod = proxyquire('../../../../../src/providers/llm/codex_spawn', {
        child_process: { spawn },
        '../../lib/hub_credentials': { resolveOpenAiAuth: () => auth }
    });
    return { ...mod, spawn };
}

describe('codex-spawn runCodexExec()', function () {
    afterEach(function () { sinon.restore(); });

    it('spawns with argv, streams the prompt, and parses JSONL output', async function () {
        const secret = 'placeholder-key-must-not-leak';
        const { runCodexExec, spawn } = loadCodex({ stdout: successJsonl('verdict') });
        const out = await runCodexExec({
            prompt: 'question', model: 'gpt-5', systemPrompt: 'rules',
            auth: { ok: true, transport: 'codex_spawn', env: {
                CODEX_HOME: '/placeholder/home', OPENAI_API_KEY: secret
            } }
        });
        const [bin, args, options] = spawn.firstCall.args;
        expect(bin).to.equal('codex');
        expect(args).to.deep.equal(['exec', '--json', '--model', 'gpt-5',
            '--sandbox', 'read-only', '--skip-git-repo-check', '-']);
        expect(JSON.stringify(args)).to.not.include(secret);
        expect(options.shell).to.not.equal(true);
        expect(spawn.firstCall.returnValue.stdin.write.calledOnce).to.equal(true);
        expect(out.result).to.equal('verdict');
        expect(out.json.usage.output_tokens).to.equal(7);
    });

    it('does not pass an ambient hub secret to the child', async function () {
        const key = 'HUB_DB_SECRET';
        const saved = process.env[key];
        process.env[key] = 'planted-secret';
        try {
            const { runCodexExec, spawn } = loadCodex({ stdout: successJsonl('verdict') });
            await runCodexExec({ prompt: 'question', model: 'gpt-5' });
            const env = spawn.firstCall.args[2].env;
            expect(env).to.not.have.property(key);
            expect(env.PATH).to.equal(process.env.PATH);
            expect(env.CODEX_HOME).to.equal('/placeholder/codex-home');
        } finally {
            if (saved === undefined) delete process.env[key];
            else process.env[key] = saved;
        }
    });

});

describe('codex-spawn failures', function () {
    afterEach(function () { sinon.restore(); });

    it('classifies a CLI login failure as vendor_config', async function () {
        const { runCodexExec } = loadCodex({ code: 1, stderr: 'Not logged in. Run codex login.' });
        let err;
        try { await runCodexExec({ prompt: 'question', model: 'gpt-5' }); }
        catch (e) { err = e; }
        expect(err).to.exist;
        expect(err.kind).to.equal('vendor_config');
        expect(err.transient).to.equal(false);
    });

    it('uses the same bounded timeout behavior as the Claude CLI', async function () {
        const { runCodexExec, spawn } = loadCodex({ noClose: true });
        let err;
        try { await runCodexExec({ prompt: 'question', model: 'gpt-5', timeoutMs: 10 }); }
        catch (e) { err = e; }
        expect(err).to.exist;
        expect(err.transient).to.equal(true);
        sinon.assert.calledWith(spawn.firstCall.returnValue.kill, 'SIGTERM');
    });

    it('terminates the child after an asynchronous stdin failure', async function () {
        const { runCodexExec, spawn } = loadCodex({ stdinError: true });
        let err;
        try { await runCodexExec({ prompt: 'question', model: 'gpt-5' }); }
        catch (e) { err = e; }
        expect(err.message).to.include('stdin error');
        expect(err.transient).to.equal(true);
        sinon.assert.calledWith(spawn.firstCall.returnValue.kill, 'SIGTERM');
    });
});
