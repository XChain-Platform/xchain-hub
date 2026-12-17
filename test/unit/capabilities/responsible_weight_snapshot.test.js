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

const { expect } = require('chai');
const sinon = require('sinon');
const proxyquire = require('proxyquire');
const rollcallGates = require('../../../src/consensus/gates/rollcall_gates_gate.js');
const round = require('../../../src/attestation/round/start_round.js');
const publisher = require('../../../src/attestation/publisher/responsible.js');

const RAW = [
    { pubkey: 'aa'.repeat(32), source: 'a', weight: '100' },
    { pubkey: 'bb'.repeat(32), source: 'b', weight: '100' }
];
const FILTERED = RAW.slice(1);
const RID = '11'.repeat(32);
const logger = { debug() {}, info() {}, warn() {}, error() {} };

let post, snapshot, hub, echo;

function setUpResponsibleWeightSnapshot() {
    echo = true;
    const gates = {
        isRollcallGatesActive: (height, network) => network === 'regtest' && height >= 100
    };
    const launchSet = proxyquire('../../../src/validators/capability_snapshot/launch_set.js', {
        '../../consensus/gates/rollcall_gates_gate.js': gates
    });
    post = sinon.stub().callsFake(async (url, body) => {
        const validators = body.params.rules_filtered === true ? FILTERED : RAW;
        return { data: { result: {
            capability: body.params.capability,
            block_index: body.params.block_index,
            rules_filtered: echo,
            count: validators.length,
            source_count: validators.length,
            validators
        } } };
    });
    const CapabilitySnapshot = proxyquire('../../../src/validators/capability_snapshot.js', {
        axios: { post },
        './capability_snapshot/launch_set.js': launchSet,
        '../observability': { getLogger: () => logger, '@global': true }
    });
    hub = {
        network: 'regtest',
        resolveBtcIndexerUrl: async () => '/rpc',
        btcIndexerHeaders: () => ({}),
        providerRegistry: { getMinStake: () => '0' }
    };
    snapshot = new CapabilitySnapshot(hub);
    hub.capabilitySnapshot = snapshot;
}

function registerFilteredSelectionTests() {
    it('uses the filtered set for round selection at activation', async function () {
        const result = await round.resolveRoundSnapshot.call({ hub }, RID, 100, true);
        expect(result.validators).to.deep.equal(FILTERED);
        expect(post.firstCall.args[1]).to.include({ method: 'getstakeweightsbycapability' });
        expect(post.firstCall.args[1].params).to.deep.equal({
            capability: 'attestation', block_index: 94, rules_filtered: true
        });
    });

    it('ranks only filtered validators for publisher failover at activation', async function () {
        const result = await publisher.computeResponsible.call({ hub, ...publisher }, RID, 100, 2, '1', 0);
        expect(result).to.deep.equal([FILTERED[0].pubkey]);
    });

    for (const invalidEcho of [undefined, false, 'true', 1]) {
        it('fails closed at activation for echo ' + String(invalidEcho), async function () {
            echo = invalidEcho;
            expect(await snapshot.getWeightSnapshot('attestation', 100, false, true)).to.equal(null);
            expect(snapshot.monitor.lastFailure.reason).to.equal('echo_mismatch');
            expect(snapshot.cache.size).to.equal(0);
        });
    }

    it('propagates a missing echo as an unavailable round and publisher rank', async function () {
        echo = undefined;
        expect(await round.resolveRoundSnapshot.call({ hub }, RID, 100, true)).to.equal(null);
        expect(await publisher.computeResponsible.call({ hub, ...publisher }, RID, 100, 2, '1', 0)).to.equal(null);
    });
}

function registerLegacyReadTests() {
    it('keeps the old request and accepts a missing echo below activation', async function () {
        echo = undefined;
        const result = await round.resolveRoundSnapshot.call({ hub }, RID, 99, true);
        expect(result.validators).to.deep.equal(RAW);
        expect(post.firstCall.args[1].params).to.deep.equal({ capability: 'attestation', block_index: 93 });
    });

    it('keeps the old request and accepts a missing echo on an inactive network', async function () {
        echo = undefined;
        hub.network = 'testnet';
        expect((await snapshot.getWeightSnapshot('attestation', 100, false, true)).validators).to.deep.equal(RAW);
        expect(post.firstCall.args[1].params).to.not.have.property('rules_filtered');
    });

    it('leaves raw tally and advisory reads unchanged while gates are active', async function () {
        echo = undefined;
        const raw = await snapshot.getWeightSnapshot('attestation', 100);
        expect(raw.validators).to.deep.equal(RAW);
        expect(await snapshot.getAdvisorySnapshot('attestation', 100, true)).to.equal(raw);
        expect(post.callCount).to.equal(1);
        expect(post.firstCall.args[1].params).to.not.have.property('rules_filtered');
    });
}

function registerCacheIsolationTests() {
    for (const filteredFirst of [false, true]) {
        it('isolates raw and filtered cache entries with filtered first ' + filteredFirst, async function () {
            const first = await snapshot.getWeightSnapshot('attestation', 100, false, filteredFirst);
            const second = await snapshot.getWeightSnapshot('attestation', 100, false, !filteredFirst);
            expect(first.validators).to.deep.equal(filteredFirst ? FILTERED : RAW);
            expect(second.validators).to.deep.equal(filteredFirst ? RAW : FILTERED);
            expect(await snapshot.getWeightSnapshot('attestation', 100, false, filteredFirst)).to.equal(first);
            expect(post.callCount).to.equal(2);
        });
    }

    it('does not reuse an inactive cache entry across activation at the same buried block', async function () {
        snapshot.reorgBufferBlocks = 106;
        echo = undefined;
        expect(await snapshot.getWeightSnapshot('attestation', 99, false, true)).to.not.equal(null);
        expect(await snapshot.getWeightSnapshot('attestation', 100, false, true)).to.equal(null);
        expect(post.callCount).to.equal(2);
    });

    it('flushes count, raw and filtered entries only for the requested capability', async function () {
        await snapshot.getSnapshot('attestation', 100);
        await snapshot.getWeightSnapshot('attestation', 100);
        await snapshot.getWeightSnapshot('attestation', 100, false, true);
        await snapshot.getWeightSnapshot('price', 100);
        expect(snapshot.flushCapability('attestation')).to.equal(3);
        expect(snapshot.cache.size).to.equal(1);
        await snapshot.getWeightSnapshot('attestation', 100, false, true);
        expect(post.callCount).to.equal(5);
    });
}

function registerDeployedBoundaryTest() {
    it('uses the deployed rolled-gates activation boundaries', function () {
        expect(rollcallGates.isRollcallGatesActive(0, 'mainnet')).to.equal(true);
        const activation = rollcallGates.ROLLCALL_GATES_ACTIVATION.testnet;
        expect(rollcallGates.isRollcallGatesActive(activation - 1, 'testnet')).to.equal(false);
        expect(rollcallGates.isRollcallGatesActive(activation, 'testnet')).to.equal(true);
    });
}

describe('Responsible weight snapshot contract', function responsibleWeightSnapshotContract() {
    beforeEach(setUpResponsibleWeightSnapshot);
    registerFilteredSelectionTests();
    registerLegacyReadTests();
    registerCacheIsolationTests();
    registerDeployedBoundaryTest();
});
