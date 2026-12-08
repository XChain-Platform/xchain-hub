'use strict';

// Copyright © 2025-2026 Dankest, LLC
// Based on XChain Platform by Dankest, LLC - https://dankest.llc
//
// SPDX-License-Identifier: AGPL-3.0-or-later

const { expect } = require('chai');
const sinon = require('sinon');
const CapabilityGossip = require('../../../src/hub/capability_gossip.js');
const { getLogger, getRegistry } = require('../../../src/observability');

const PUBKEY = '02' + 'aa'.repeat(32);
const CAPABILITY = 'oracle_publish';

function message(blockAt, capability = CAPABILITY){
    return { type: 'CAPABILITY_ACTIVATED', sender: 'peer', sig_pubkey: PUBKEY,
        data: { pubkey: PUBKEY, capability, block_at: blockAt } };
}

function makeHub(tip){
    const hub = new CapabilityGossip();
    hub.calls = [];
    hub.resolveBtcLatestBlock = sinon.stub().resolves(tip);
    hub.capabilitySnapshot = {
        getSnapshot: sinon.stub().resolves({ validators: [] }),
        isInSnapshot: sinon.stub().returns(true)
    };
    hub.capabilityRegistry = {
        getCapabilities: () => [CAPABILITY],
        setSelfTestResult: sinon.stub().callsFake(async () => hub.calls.push('self')),
        setQualification: sinon.stub().callsFake(async (...args) => hub.calls.push(['qualified', ...args])),
        setEnabled: sinon.stub().callsFake(async () => hub.calls.push('enabled'))
    };
    return hub;
}

function dropped(reason){
    const counter = getRegistry().get('xchain_capability_claim_dropped_total');
    return counter ? counter.get({ reason }) : 0;
}

function registerWarningMessageTest(){
    it('names the indexer capability set and the attestation rolled-gate filter', async function () {
        const localTip = 1000;
        const snapshotBlockIndex = 994;
        const hub = makeHub(localTip);
        hub.capabilityRegistry.getCapabilities = () => [CAPABILITY, 'attestation'];
        hub.capabilitySnapshot.getSnapshot.resolves({ validators: [], blockIndex: snapshotBlockIndex });
        hub.capabilitySnapshot.isInSnapshot.returns(false);

        await hub.handleCapabilityMessage(message(localTip));
        await hub.handleCapabilityMessage(message(localTip, 'attestation'));

        expect(getLogger().warn.firstCall.args[0]).to.equal(
            'Capability activation from peer for "oracle_publish" rejected: pubkey ' + PUBKEY +
            ' is absent from the indexer\'s "oracle_publish" capability set at buried height ' +
            snapshotBlockIndex + '.'
        );
        expect(getLogger().warn.secondCall.args[0]).to.equal(
            'Capability activation from peer for "attestation" rejected: pubkey ' + PUBKEY +
            ' is absent from the indexer\'s "attestation" capability set at buried height ' +
            snapshotBlockIndex + '. ' +
            'The indexer\'s rolled-gate filter may have excluded it.'
        );
        expect(snapshotBlockIndex).to.not.equal(localTip);
    });
}

describe('capability gossip snapshot height boundary', function () {
    beforeEach(function () { sinon.stub(getLogger(), 'warn'); });
    afterEach(function () { sinon.restore(); });

    it('uses one cached own tip for every peer claim and fetches only that height', async function () {
        const hub = makeHub(1000);
        for(let i = 0; i < 50; i++) await hub.handleCapabilityMessage(message(980 + i));
        expect(hub.resolveBtcLatestBlock.callCount).to.equal(1);
        expect(hub.capabilitySnapshot.getSnapshot.callCount).to.equal(50);
        expect(hub.capabilitySnapshot.getSnapshot.getCalls().every(call => call.args[1] === 1000)).to.equal(true);
        expect(hub.capabilityRegistry.setQualification.getCalls().every(call => call.args[3] === 1000)).to.equal(true);
    });

    registerWarningMessageTest();

    for(const [label, value, reason] of [
        ['too new', 1200, 'out_of_range'], ['too old', 800, 'out_of_range'],
        ['nonnumeric', 'abc', 'bad_height'], ['fractional', 1.5, 'bad_height'],
        ['unsafe integer', 2 ** 60, 'bad_height']
    ]){
        it('drops a ' + label + ' claim before state changes or snapshot reads', async function () {
            const hub = makeHub(1000);
            const before = dropped(reason);
            await hub.handleCapabilityMessage(message(value));
            expect(hub.calls).to.deep.equal([]);
            expect(hub.capabilitySnapshot.getSnapshot.called).to.equal(false);
            expect(dropped(reason) - before).to.equal(1);
        });
    }

    it('drops an unknown capability before state changes or snapshot reads', async function () {
        const hub = makeHub(1000);
        const before = dropped('unknown_capability');
        await hub.handleCapabilityMessage(message(1000, 'made_up'));
        expect(hub.calls).to.deep.equal([]);
        expect(hub.capabilitySnapshot.getSnapshot.called).to.equal(false);
        expect(dropped('unknown_capability') - before).to.equal(1);
    });

    it('rejects a malformed height even when no snapshot service is configured', async function () {
        const hub = makeHub(1000);
        delete hub.capabilitySnapshot;
        const before = dropped('bad_height');
        await hub.handleCapabilityMessage(message('bad'));
        expect(hub.calls).to.deep.equal([]);
        expect(dropped('bad_height') - before).to.equal(1);
    });

    it('accepts without a fetch when the own tip is unresolved', async function () {
        const hub = makeHub(null);
        await hub.handleCapabilityMessage(message(1000));
        expect(hub.capabilitySnapshot.getSnapshot.called).to.equal(false);
        expect(hub.capabilityRegistry.setQualification.calledWith(PUBKEY, CAPABILITY, true, null)).to.equal(true);
        const counter = getRegistry().get('xchain_capability_qualification_unverified_total');
        expect(counter.get({ capability: CAPABILITY, reason: 'no_tip' })).to.be.greaterThan(0);
    });
});
