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

// The production route of a chain-era ATTEST v7: startAttestation() with the real
// signer loader reading HUB_SIGNER_MODULE / HUB_BTC_SIGNER_MODULE and the real
// AttestationPublisher choosing a broadcaster. A v7 binds only on a BTC indexer, so
// it must reach a BTC-declaring signer. A validator that has none boots, names the
// missing settings at ERROR and on its publisher stats; only a configured BTC module
// that fails to load or declares the wrong chains fails the boot.

const fs         = require('fs');
const os         = require('os');
const path       = require('path');
const sinon      = require('sinon');
const { expect } = require('chai');
const proxyquire = require('proxyquire');
const AttestationPublisher = require('../../../../src/attestation/publisher.js');
const { DB_METHODS } = require('../../../helpers/mockHub.js');
const { getLogger } = require('../../../../src/observability');

const V7 = 'ATTEST|7|' + 'ab'.repeat(32) + '|http_get|e30=|ok|200|1765000000|btc:120|1|' +
           '11'.repeat(32) + '|' + 'cd'.repeat(64);
const ENV_KEYS = ['HUB_SIGNER_MODULE', 'HUB_BTC_SIGNER_MODULE', 'BTC_ENCODER_URL', 'ATTEST_ENABLED',
                  'ATTESTATION_QUEUE_PATH'];

let tmpDir, savedEnv, Hub, logError;

// A signer module on disk that records every payload handed to its broadcast.
function writeSigner(name, chains) {
    const file = path.join(tmpDir, name + '.js');
    const decl = chains ? 'chains: ' + JSON.stringify(chains) + ',' : '';
    fs.writeFileSync(file, "'use strict';\nconst calls = [];\nmodule.exports = { " + decl +
        " calls, async walletSign() { return '00'; }," +
        " async broadcast(payload, opts) { calls.push({ payload, opts }); return { txid: 'ee'.repeat(32) }; } };\n");
    return file;
}

function v7Calls(file) {
    return require(file).calls.filter((c) => c.payload.startsWith('ATTEST|7|'));
}

function engine() {
    return function () {
        return { start: sinon.stub().resolves(), on: sinon.stub(), setConsensus: sinon.stub(),
                 load: sinon.stub().resolves(), loadGovernanceHistory: sinon.stub().resolves(),
                 listProviderIds: sinon.stub().returns([]) };
    };
}

function makeHub(network) {
    const hub = new Hub('host', 3306, 'db', 'user', 'pass', { P2P_PORT: 10001, HUB_NETWORK: network });
    hub.peerManager = { on: () => {} };
    return hub;
}

// The ERROR lines that name a chain-era gap.
function gapErrors() {
    return logError.getCalls().map((c) => String(c.args[0])).filter((m) => /chain-era ATTEST v7/.test(m));
}

// Boot, then hand the publisher's chosen broadcaster a v7 the way the live path does.
async function bootAndSend(network) {
    const hub = makeHub(network);
    const err = await hub.startAttestation().then(() => null, (e) => e);
    const pub = hub.attestationPublisher;
    const send = pub ? pub.getBroadcaster() : null;
    if (send) await send(V7, {});
    return { hub, err, send };
}

// The hub under test, compiled once: proxyquire recompiles XChainHub's whole tree.
function useHarness() {
    before(function () {
        this.timeout(30000);
        if (Hub) return;
        const mockDb = { ...DB_METHODS, doQuery: sinon.stub().resolves([]), close: sinon.stub().resolves() };
        Hub = proxyquire('../../../../src/XChainHub', {
            './db': function () { return mockDb; },
            './validators/provider_registry.js': engine(),
            './attestation/consensus.js': engine(),
            './attestation/round.js': engine(),
            './attestation/spot_checker.js': engine(),
            './attestation/response_mirror.js': engine(),
            './attestation/batch_publisher.js': engine(),
            './attestation/relay.js': engine(),
            './consensus/full_node_challenge_round.js': engine(),
            './rollcall/round.js': engine(),
            './validators/slash_detector.js': engine()
        });
    });

    beforeEach(function () {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'chain-era-btc-route-'));
        savedEnv = {};
        for (const k of ENV_KEYS) { savedEnv[k] = process.env[k]; delete process.env[k]; }
        process.env.ATTESTATION_QUEUE_PATH = path.join(tmpDir, 'attestation-queue.jsonl');
        process.env.BTC_ENCODER_URL = 'http://127.0.0.1:9';
        sinon.stub(AttestationPublisher.prototype, 'start').resolves();
        logError = sinon.spy(getLogger(), 'error');
    });

    afterEach(function () {
        sinon.restore();
        for (const k of ENV_KEYS) {
            if (savedEnv[k] === undefined) delete process.env[k];
            else process.env[k] = savedEnv[k];
        }
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });
}

describe('startAttestation(): a chain-era ATTEST v7 never goes to DOGE', function () {
    useHarness();

    it('reports no chain-era readiness gap on unarmed mainnet', async function () {
        const { hub, err, send } = await bootAndSend('mainnet');

        expect(err).to.equal(null);
        expect(send).to.equal(null);
        expect(gapErrors()).to.have.length(0);
        expect(hub.attestationPublisher.getPublisherStats().chainEraBroadcastGap).to.equal(null);
    });

    it('never hands a v7 to a DOGE-only HUB_SIGNER_MODULE; a testnet validator boots and names the gap at ERROR and on its stats', async function () {
        const doge = writeSigner('doge-only');
        process.env.HUB_SIGNER_MODULE = doge;

        const { hub, err, send } = await bootAndSend('testnet');

        expect(err).to.equal(null);
        expect(send).to.equal(null);
        expect(v7Calls(doge)).to.have.length(0);
        expect(gapErrors()).to.have.length(1);
        expect(gapErrors()[0]).to.match(/HUB_BTC_SIGNER_MODULE/);
        expect(hub.attestationPublisher.getPublisherStats().chainEraBroadcastGap).to.match(/HUB_BTC_SIGNER_MODULE/);
    });

    it('logs an ERROR naming the gap when a chain-era entry this validator leads meets no BTC broadcaster', async function () {
        process.env.HUB_SIGNER_MODULE = writeSigner('doge-leader');
        const { hub } = await bootAndSend('testnet');
        logError.resetHistory();

        await hub.attestationPublisher.broadcastFinalized({ request: { block_index: 981500 } }, 'ab'.repeat(32), V7, 'ok');

        expect(gapErrors()).to.have.length(1);
        expect(gapErrors()[0]).to.match(/HUB_BTC_SIGNER_MODULE/).and.include('abababababababab');
    });

    it('boots a regtest stack with a DOGE-only signer but still keeps the v7 off DOGE', async function () {
        const doge = writeSigner('doge-regtest');
        process.env.HUB_SIGNER_MODULE = doge;

        const { err } = await bootAndSend('regtest');

        expect(err).to.equal(null);
        expect(v7Calls(doge)).to.have.length(0);
        expect(gapErrors()).to.have.length(1);
    });
});

describe('startAttestation(): a chain-era ATTEST v7 reaches a BTC broadcaster', function () {
    useHarness();

    it('routes the v7 to HUB_BTC_SIGNER_MODULE with the BTC chain, beside a DOGE-only HUB_SIGNER_MODULE', async function () {
        const doge = writeSigner('doge-beside');
        const btc = writeSigner('btc-module');
        process.env.HUB_SIGNER_MODULE = doge;
        process.env.HUB_BTC_SIGNER_MODULE = btc;

        const { hub, err } = await bootAndSend('testnet');

        expect(err).to.equal(null);
        expect(v7Calls(doge)).to.have.length(0);
        expect(v7Calls(btc)).to.have.length(1);
        expect(v7Calls(btc)[0].opts).to.deep.equal({ chain: 'BTC' });
        expect(gapErrors()).to.have.length(0);
        expect(hub.attestationPublisher.getPublisherStats().chainEraBroadcastGap).to.equal(null);
    });

    it("wires a HUB_SIGNER_MODULE declaring chains: ['BTC'] and sends the v7 through it", async function () {
        const btc = writeSigner('btc-only', ['BTC']);
        process.env.HUB_SIGNER_MODULE = btc;

        const { err } = await bootAndSend('testnet');

        expect(err).to.equal(null);
        expect(v7Calls(btc)).to.have.length(1);
        expect(v7Calls(btc)[0].opts).to.deep.equal({ chain: 'BTC' });
    });

    it('passes chain BTC to a module declaring both chains, so its one broadcast can route', async function () {
        const dual = writeSigner('dual', ['DOGE', 'BTC']);
        process.env.HUB_SIGNER_MODULE = dual;

        const { err } = await bootAndSend('testnet');

        expect(err).to.equal(null);
        expect(v7Calls(dual).map((c) => c.opts)).to.deep.equal([{ chain: 'BTC' }]);
    });

});

describe('startAttestation(): a validator with no BTC route for the chain era', function () {
    useHarness();

    it('boots a testnet validator with a BTC signer but no BTC_ENCODER_URL and names the missing encoder at ERROR', async function () {
        const btc = writeSigner('btc-no-encoder');
        process.env.HUB_BTC_SIGNER_MODULE = btc;
        delete process.env.BTC_ENCODER_URL;

        const { hub, err } = await bootAndSend('testnet');

        expect(err).to.equal(null);
        expect(v7Calls(btc)).to.have.length(1);
        expect(gapErrors()).to.have.length(1);
        expect(gapErrors()[0]).to.match(/BTC_ENCODER_URL/).and.not.match(/HUB_BTC_SIGNER_MODULE,/);
        expect(hub.attestationPublisher.getPublisherStats().chainEraBroadcastGap).to.match(/BTC_ENCODER_URL/);
    });

    it('refuses a HUB_BTC_SIGNER_MODULE whose chains leave out BTC', async function () {
        process.env.HUB_BTC_SIGNER_MODULE = writeSigner('btc-wrong', ['DOGE']);

        const { err } = await bootAndSend('testnet');

        expect(err).to.be.an('error');
        expect(err.message).to.match(/HUB_BTC_SIGNER_MODULE .* without BTC/);
    });

    it('refuses a boot whose HUB_BTC_SIGNER_MODULE names a file that is not there, naming the setting and path', async function () {
        const missing = path.join(tmpDir, 'absent-btc-signer.js');
        process.env.HUB_BTC_SIGNER_MODULE = missing;

        const { err } = await bootAndSend('testnet');

        expect(err).to.be.an('error');
        expect(err.message).to.include('HUB_BTC_SIGNER_MODULE failed to load').and.include(missing);
    });

    it('boots a signer-less testnet validator with no broadcaster and names the gap at ERROR', async function () {
        const { err, send } = await bootAndSend('testnet');

        expect(err).to.equal(null);
        expect(send).to.equal(null);
        expect(gapErrors()).to.have.length(1);
    });

    it('boots a testnet validator whose publisher is switched off (ATTEST_ENABLED=false)', async function () {
        process.env.HUB_SIGNER_MODULE = writeSigner('doge-disabled');
        process.env.ATTEST_ENABLED = 'false';

        const { hub, err } = await bootAndSend('testnet');

        expect(err).to.equal(null);
        expect(gapErrors()).to.have.length(0);
        expect(hub.attestationPublisher.getPublisherStats().chainEraBroadcastGap).to.equal(null);
    });
});
