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

// The oracle and cross-chain engines subscribe to the same 'message' fan-out as
// config PBFT and run these handlers synchronously, so a signed envelope with
// null or absent `data` thrown from any of them exits the hub the same way.
// Each case drives the engine's own handleMessage, the function its listener
// calls, and asserts the frame is dropped and recorded instead.

const sinon             = require('sinon');
const { expect }        = require('chai');
const OracleConsensus   = require('../../../../src/oracle/consensus');
const OracleRound       = require('../../../../src/oracle/round');
const CrossChainEngine  = require('../../../../src/cross_chain/engine');
const diagnostics       = require('../../../../src/consensus/diagnostics');
const observability     = require('../../../../src/observability');
const { createMockHub } = require('../../../helpers/mockHub');
const { pubkeyForTestSender } = require('../../../helpers/fixtures');

const PEER = 'ws://peer:10001';

// Per-test state, rebuilt in beforeEach.
const t = {};

function envelope(type, { omitData = false } = {}) {
    const env = { id: 'nd-' + type, type, sender: PEER, timestamp: Date.now(),
        sig_pubkey: pubkeyForTestSender(PEER), sig: 'aa'.repeat(64) };
    if (!omitData) env.data = null;
    return env;
}

function counterValue(phase) {
    const line = observability.getRegistry().render().split('\n')
        .find(l => l.startsWith(`xchain_pbft_drops_total{reason="malformed",phase="${phase}"}`));
    return line ? Number(line.trim().split(' ').pop()) : 0;
}

function label(omitData) { return omitData ? 'absent' : 'null'; }

function oracleConsensus() {
    return new OracleConsensus(t.hub, { getSubmissions: sinon.stub().returns(new Map()) });
}

function registerOracleConsensusCases() {
    for (const [type, phase] of [['ORACLE_PREPARE', 'prepare'], ['ORACLE_COMMIT', 'commit']]) {
        for (const omitData of [false, true]) {
            it(`OracleConsensus drops ${type} with data ${label(omitData)} as malformed`, function () {
                const oc = oracleConsensus();
                try {
                    expect(() => oc.handleMessage(envelope(type, { omitData }))).to.not.throw();
                    expect(counterValue(phase)).to.equal(1);
                    expect(oc.earlyMessages.size).to.equal(0);
                } finally { oc.stop(); }
            });
        }
    }
}

function registerOracleRoundCases() {
    for (const omitData of [false, true]) {
        it(`OracleRound drops ORACLE_PRICE_SUBMIT with data ${label(omitData)} as malformed`, function () {
            const round = new OracleRound(t.hub);
            expect(() => round.handleMessage(envelope('ORACLE_PRICE_SUBMIT', { omitData }))).to.not.throw();
            expect(counterValue('submit')).to.equal(1);
            expect(round.submissions.size).to.equal(0);
        });
    }
}

function registerCrossChainCases() {
    for (const [type, phase] of [['XCHAIN_ATTEST_PREPARE', 'xchain_prepare'], ['XCHAIN_ATTEST_COMMIT', 'xchain_commit']]) {
        for (const omitData of [false, true]) {
            it(`CrossChainEngine drops ${type} with data ${label(omitData)} as malformed`, function () {
                const cc = new CrossChainEngine(t.hub);
                expect(() => cc.handleMessage(envelope(type, { omitData }))).to.not.throw();
                expect(counterValue(phase)).to.equal(1);
                expect(cc.pendingAttestations.size).to.equal(0);
            });
        }
    }
}

function registerThrottleCase() {
    it('throttles a malformed flood from one IP to one line while counting every drop', function () {
        const oc = oracleConsensus();
        try {
            for (let i = 0; i < 20; i++) {
                oc.handleMessage(diagnostics.stampRemoteIp(envelope('ORACLE_PREPARE'), '203.0.113.9'));
            }
            expect(t.sink.lines.filter(l => l.includes('PBFT_DROP') && l.includes('reason=malformed')))
                .to.have.lengthOf(1);
            expect(counterValue('prepare')).to.equal(20);
        } finally { oc.stop(); }
    });

    it('never lets a malformed flood mute the same IP\'s unknown-sender line', function () {
        const ip = '203.0.113.9';
        diagnostics.noteDrop({ reason: 'malformed', phase: 'prepare',
            envelope: diagnostics.stampRemoteIp({ sender: PEER }, ip) });
        diagnostics.noteDrop({ reason: 'unknown_sender', phase: 'prepare',
            envelope: diagnostics.stampRemoteIp({ sender: PEER }, ip) });
        const lines = t.sink.lines.filter(l => l.includes('PBFT_DROP'));
        expect(lines).to.have.lengthOf(2);
        expect(lines.some(l => l.includes('reason=unknown_sender'))).to.equal(true);
    });
}

describe('Oracle and cross-chain sync handlers: null or absent data', function () {
    beforeEach(function () {
        observability._resetObservability();
        diagnostics.resetDiagnostics();
        t.sink = { lines: [] };
        const push = (m) => t.sink.lines.push(m);
        observability.installObservability(null, {
            service: 'xchain-hub', env: {}, console: { log: push, warn: push, error: push }
        });
        t.hub = createMockHub();
    });

    afterEach(function () {
        sinon.restore();
        observability._resetObservability();
        diagnostics.resetDiagnostics();
    });

    registerOracleConsensusCases();
    registerOracleRoundCases();
    registerCrossChainCases();
    registerThrottleCase();
});
