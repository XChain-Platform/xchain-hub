'use strict';

// Copyright © 2025–2026 Dankest, LLC
// Based on XChain Platform by Dankest, LLC – https://dankest.llc
//
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// This file is part of XChain Platform. Licensed under the GNU Affero
// General Public License v3.0 or later; see LICENSE.md.
//
// ISOLATION GUARD: a co-sign test ends with the round it handled still pending, and each
// handled PROPOSE arms a round watchdog and a pending-round timer on a real clock. When
// nothing stops the engine those timers fire inside a later test file and write round_lost
// records into its log. This runs the co-sign file in a nested mocha, records the timers
// still armed when it ends, fires them as if their delay had passed in the next file, and
// asserts no round_lost record appears.

const path          = require('path');
const mochaModule   = require('mocha');
const Mocha         = mochaModule.Mocha || mochaModule;
const { expect }    = require('chai');
const observability = require('../../../../../src/observability');
const diagnostics   = require('../../../../../src/consensus/diagnostics');

// Loaded here, at file load, so the nested run below times its tests and not the cold require.
require('../../../../../src/oracle/consensus');
require('../../../../helpers/mockHub');
require('../../../../helpers/fixtures');

const COSIGN_FILE = path.join(__dirname, '..', '..', 'consensus', 'propose',
    'oracle_consensus_propose_even_reference.test.js');

// Run one file in a nested mocha under a timer recorder; resolves to the timers still armed.
async function armedTimersAfter(file) {
    const armed = new Map();
    const realSet   = global.setTimeout;
    const realClear = global.clearTimeout;
    global.setTimeout = function (fn, delay, ...args) {
        const t = realSet(function () { armed.delete(t); return fn(...args); }, delay);
        armed.set(t, { fn, args, delay });
        return t;
    };
    global.clearTimeout = function (t) { armed.delete(t); return realClear(t); };
    try {
        delete require.cache[require.resolve(file)];
        const nested = new Mocha({ reporter: function () {}, timeout: 5000 });
        nested.addFile(file);
        await nested.loadFilesAsync();
        const failures = await new Promise(resolve => nested.run(resolve));
        return { failures, armed };
    } finally {
        global.setTimeout = realSet;
        global.clearTimeout = realClear;
    }
}

describe('co-sign tests leave no armed round timers behind', function () {
    let lines;

    beforeEach(function () {
        observability._resetObservability();
        diagnostics.resetDiagnostics();
        lines = [];
        const push = (m) => lines.push(m);
        observability.installObservability(null, {
            service: 'xchain-hub', env: {}, console: { log: push, warn: push, error: push }
        });
    });
    afterEach(function () {
        observability._resetObservability();
        diagnostics.resetDiagnostics();
    });

    it('the co-sign file ends with no timer that could write a round_lost record into the next file', async function () {
        const { failures, armed } = await armedTimersAfter(COSIGN_FILE);
        expect(failures, 'the co-sign file itself passes').to.equal(0);

        // The next file's clock has moved on: every timer still armed now fires.
        const stillArmed = [...armed.values()].filter(t => t.delay >= 1000);
        for (const t of stillArmed) t.fn(...t.args);

        const stray = lines.filter(l => l.includes('reason=round_lost'));
        expect(stray, 'round_lost records written by the co-sign file engines').to.deep.equal([]);
    });
});
