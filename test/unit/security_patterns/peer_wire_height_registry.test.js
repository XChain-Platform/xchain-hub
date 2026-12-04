'use strict';

// Copyright © 2025-2026 Dankest, LLC
// Based on XChain Platform by Dankest, LLC - https://dankest.llc
//
// SPDX-License-Identifier: AGPL-3.0-or-later

const assert = require('node:assert');
const crypto = require('node:crypto');
const sinon = require('sinon');
const ValidatorIdentity = require('../../../src/validators/identity.js');
const RetractionConsensus = require('../../../src/consensus/retraction.js');
const retractionWire = require('../../../src/consensus/retraction/wire.js');
const StateCheckpointEngine = require('../../../src/anchor/checkpoint_engine.js');
const checkpointWire = require('../../../src/anchor/checkpoint_engine/constants.js');
const CapabilityGossip = require('../../../src/hub/capability_gossip.js');

const TIP = 5000;
const TOLERANCE = 144;
const PUBKEY = '02' + 'aa'.repeat(32);

function dispatcherCases(Type, wire){
    const source = Type.prototype.handleMessage.toString();
    const cases = [];
    const pattern = /case\s+(?:([A-Z][A-Z0-9_]*)|(['"])(.*?)\2)\s*:\s*this\.([A-Za-z_$][\w$]*)/g;
    for(let match; (match = pattern.exec(source)); ){
        const type = match[1] ? wire[match[1]] : match[3];
        assert.strictEqual(typeof type, 'string', 'unresolved dispatcher case ' + match[0]);
        assert.strictEqual(typeof Type.prototype[match[4]], 'function', 'missing handler ' + match[4]);
        cases.push({ type, method: match[4] });
    }
    return cases;
}

function comparedTypes(member){
    const types = [];
    const pattern = /envelope\.type\s*===\s*(['"])(.*?)\1/g;
    for(let match; (match = pattern.exec(member.toString())); ) types.push(match[2]);
    return [...new Set(types)];
}

function retractionEnvelope(type, block){
    return { type, data: { sig_pubkey: PUBKEY, sig: 'invalid', signatures: [],
        retraction: { table: 'cross_chain_calls', source_chain: 'DOGE',
            from_action_index: 1, snapshot_block: block } } };
}

function retractionHarness(tip){
    const identity = new ValidatorIdentity('11'.repeat(32));
    const context = Object.assign(Object.create(RetractionConsensus.prototype), {
        identity, network: 'regtest', pending: new Map(), localIntents: new Map(), finalized: new Set(),
        peerManager: { broadcast() {} }, resolveSnapshotBlock: sinon.stub().resolves(tip),
        resolveCapabilityValidators: sinon.stub().resolves([]),
        roundId: value => crypto.createHash('sha256').update(value).digest('hex'),
    });
    return context;
}

function checkpoint(block){
    return { chain: 'BTC', network: 'regtest', block_index: 1,
        block_hash: '11'.repeat(32), ledger_hash: '22'.repeat(32),
        actions_hash: '33'.repeat(32), contract_hash: '44'.repeat(32),
        checkpoint_seq: block, snapshot_block: block };
}

function checkpointHarness(tip, block){
    const cp = checkpoint(block);
    return Object.assign(Object.create(StateCheckpointEngine.prototype), {
        identity: { getPubkeyHex: () => '03' + 'bb'.repeat(32) }, network: 'regtest', pending: new Map(),
        cosignToleranceBlocks: TOLERANCE, _malformedFinalized: 0, _subQuorumFinalized: 0,
        _staleFinalized: 0, _finalizedTipUnresolved: 0,
        normalizeCheckpoint: () => cp, normalizeFinalizedCheckpoint: () => cp,
        refuseSupersedeBelowGate() {}, assertCheckpointNetwork() {}, declinesNetworkMismatch: () => false,
        noteCosignDecline() {}, preAuthDeclineLogDue: () => false,
        resolveSnapshotBlock: sinon.stub().resolves(tip),
        resolveCapabilityValidators: sinon.stub().resolves([]),
    });
}

function checkpointEnvelope(type, block){
    return { type, data: { checkpoint: checkpoint(block), sig_pubkey: PUBKEY,
        sig: 'invalid', signatures: [], id: 'missing' } };
}

async function dispatchAndSettle(context, envelope){
    context.handleMessage(envelope);
    await new Promise(resolve => setImmediate(resolve));
    await new Promise(resolve => setImmediate(resolve));
}

function heightCases(Type, wire){
    return dispatcherCases(Type, wire).filter(entry =>
        Type.prototype[entry.method].toString().includes('snapshot_block'));
}

function capabilityHarness(tip){
    const hub = new CapabilityGossip();
    hub.resolveBtcLatestBlock = sinon.stub().resolves(tip);
    hub.capabilitySnapshot = { getSnapshot: sinon.stub().resolves({ validators: [] }),
        isInSnapshot: sinon.stub().returns(true) };
    hub.capabilityRegistry = { getCapabilities: () => ['oracle_publish'],
        setSelfTestResult: sinon.stub().resolves(), setQualification: sinon.stub().resolves(),
        setEnabled: sinon.stub().resolves() };
    return hub;
}

function capabilityEnvelope(type, block){
    return { type, sender: 'peer', sig_pubkey: PUBKEY,
        data: { pubkey: PUBKEY, capability: 'oracle_publish', block_at: block } };
}

describe('peer wire height registry class guard @security', function(){
    afterEach(function(){ sinon.restore(); });

    it('derives and drives every retraction and checkpoint handler from its dispatcher', async function(){
        for(const [Type, wire] of [[RetractionConsensus, retractionWire], [StateCheckpointEngine, checkpointWire]]){
            const entries = dispatcherCases(Type, wire);
            assert.ok(entries.length >= 3, 'dispatcher exposed only ' + entries.length + ' cases');
            const driven = [];
            const context = Object.create(Type.prototype);
            for(const entry of entries) context[entry.method] = () => { driven.push(entry.method); return Promise.resolve(); };
            for(const entry of entries) await dispatchAndSettle(context, { type: entry.type, data: {} });
            assert.deepStrictEqual(driven.sort(), entries.map(entry => entry.method).sort());
        }
    });

    it('fences both directions for every height-bearing retraction dispatcher member', async function(){
        const entries = heightCases(RetractionConsensus, retractionWire);
        assert.ok(entries.length >= 2, 'expected sign request and finalized height handlers');
        for(const entry of entries){
            for(const block of [TIP - TOLERANCE - 1, TIP + TOLERANCE + 1]){
                const context = retractionHarness(TIP);
                await dispatchAndSettle(context, retractionEnvelope(entry.type, block));
                assert.strictEqual(context.resolveCapabilityValidators.called, false,
                    entry.method + ' resolved validators at hostile block ' + block);
            }
            const boundary = retractionHarness(TIP);
            await dispatchAndSettle(boundary, retractionEnvelope(entry.type, TIP + TOLERANCE));
            assert.strictEqual(boundary.resolveCapabilityValidators.calledOnce, true,
                entry.method + ' positive boundary never reached validator resolution');
        }
    });

    it('fences peer checkpoint heights before every dispatcher member resolves validators', async function(){
        const entries = heightCases(StateCheckpointEngine, checkpointWire);
        assert.ok(entries.length >= 2, 'expected sign request and finalized height handlers');
        for(const entry of entries){
            const context = checkpointHarness(TIP, TIP + TOLERANCE + 1);
            await dispatchAndSettle(context, checkpointEnvelope(entry.type, TIP + TOLERANCE + 1));
            assert.strictEqual(context.resolveCapabilityValidators.called, false,
                entry.method + ' resolved validators for a future checkpoint');
        }
    });

    it('drives every capability message type and refuses peer-selected snapshot heights', async function(){
        const types = comparedTypes(CapabilityGossip.prototype.handleCapabilityMessage);
        assert.ok(types.length >= 3, 'capability dispatcher exposed only ' + types.length + ' types');
        const hostile = capabilityHarness(TIP);
        for(const type of types)
            await hostile.handleCapabilityMessage(capabilityEnvelope(type, TIP + TOLERANCE + 1));
        assert.strictEqual(hostile.capabilitySnapshot.getSnapshot.called, false);

        const boundary = capabilityHarness(TIP);
        for(const type of types)
            await boundary.handleCapabilityMessage(capabilityEnvelope(type, TIP + TOLERANCE));
        assert.strictEqual(boundary.capabilitySnapshot.getSnapshot.calledOnce, true,
            'capability activation positive boundary never reached the snapshot sink');
    });
});
