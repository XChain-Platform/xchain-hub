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

// A bundle the publisher adopts can be its OWN lost-ACK send, and that publisher is
// the only writer of the bundle's reward attestation. So an attested adoption the
// indexer binds to this hub records and defers the reward like a fresh send; a peer's
// bundle, or one whose ownership cannot be read, still records nothing.

const { expect }           = require('chai');
const StateAnchorPublisher = require('../../../../../src/anchor/publisher');
const arMod                = require('../../../../../src/consensus/gates/anchor_reward_gate.js');

const ME    = 'cd'.repeat(32);
const OTHER = 'ef'.repeat(32);
const TXID  = 'ab'.repeat(32);
const NET   = 'regtest';
const SNAP  = 100;
const SIGS  = [{ pubkey: '11'.repeat(32), sig: '22'.repeat(64) }];
const GROUP = [{ chain: 'BTC', network: NET, block_index: 494, checkpoint_seq: 7, snapshot_block: SNAP }];

function anchorRow(version, over) {
    return Object.assign({ version: version, status: 'valid', checkpoint_network: NET, checkpoint_chain: 'BTC',
        publisher: ME, snapshot_block: SNAP, action_index: 0, confirmations: 1 }, over);
}

function makePub(answer) {
    let pub = Object.create(StateAnchorPublisher.prototype);
    pub.dogeConfirmations = 6;
    pub.announceQueueMax = 100;
    pub._deferredRewardAttest = new Map();
    pub.rewardCalls = [];
    pub.recordReward = (...a) => { pub.rewardCalls.push(a); };
    pub.rpcCalls = 0;
    pub.indexerCall = async (coin, method, params) => {
        pub.rpcCalls++;
        if (typeof answer === 'function') return answer(coin, method, params);
        return answer;
    };
    return pub;
}

function adopt(pub, attested, anchorVersion, stampedAllSections) {
    return pub.recordBundleReward(GROUP, ME, attested, attested ? SIGS : [], { exists: true, txid: TXID },
                                  NET, SNAP, TXID, anchorVersion, stampedAllSections);
}

function onlyEntry(pub) {
    expect(pub._deferredRewardAttest.size, 'exactly one deferred reward attestation').to.equal(1);
    return [...pub._deferredRewardAttest.values()][0];
}

describe('StateAnchorPublisher: reward on an adopted own bundle', function () {
    registerOwnAdoptionCases();
    registerFreshSendCases();
    registerSkippedAdoptionCases();
    registerPublishStampCases();
    registerPublishRewardCases();
});

function registerOwnAdoptionCases() {
    for (let version of [0, 3]) {
        it('defers the reward for an attested adoption of its own v' + version + ' bundle', async function () {
            let pub = makePub({ exists: true, truncated: false, anchors: [anchorRow(version)] });
            expect(await adopt(pub, true, version)).to.equal('ours');
            let e = onlyEntry(pub);
            expect(e.txid).to.equal(TXID);
            expect(e.publisher).to.equal(ME);
            expect(e.federate).to.equal(true);
            expect(e.rewardType).to.equal('anchor_bundle');
            expect(e.anchorVersion).to.equal(version);
            expect(e.attestSigs).to.deep.equal(SIGS);
            expect(pub.rewardCalls.length, 'records the hub-local reward once').to.equal(1);
        });

        it('withholds the local reward when adopted own v' + version + ' lost the stamp', async function () {
            const pub = makePub({ exists: true, truncated: false, anchors: [anchorRow(version)] });
            expect(await adopt(pub, true, version, false)).to.equal('ours');
            expect(pub.rewardCalls, 'the losing local row stays absent').to.deep.equal([]);
            expect(onlyEntry(pub).txid, 'the mined-anchor attestation remains deferred').to.equal(TXID);
        });
    }

    it('preserves the adopted local reward below the reward activation', async function () {
        const prior = arMod.ANCHOR_REWARD_ACTIVATION.regtest;
        arMod.ANCHOR_REWARD_ACTIVATION.regtest = SNAP + 1;
        try {
            const pub = makePub({ exists: true, truncated: false, anchors: [anchorRow(0)] });
            expect(await adopt(pub, true, 0, false)).to.equal('ours');
            expect(pub.rewardCalls, 'the pre-activation row remains unchanged').to.have.length(1);
            expect(onlyEntry(pub).txid, 'the legacy attestation remains deferred').to.equal(TXID);
        } finally {
            arMod.ANCHOR_REWARD_ACTIVATION.regtest = prior;
        }
    });
}

function registerFreshSendCases() {
    it('still defers the reward for a fresh send, with no ownership lookup', async function () {
        let pub = makePub(() => { throw new Error('a fresh send must not look ownership up'); });
        expect(await pub.recordBundleReward(GROUP, ME, true, SIGS, { txid: TXID }, NET, SNAP, TXID, 0))
            .to.equal(null);
        expect(onlyEntry(pub).txid).to.equal(TXID);
        expect(pub.rpcCalls).to.equal(0);
    });

    it('holds only the hub-local reward when a fresh send loses a section stamp', async function () {
        const pub = makePub(() => { throw new Error('a fresh send must not look ownership up'); });
        expect(await pub.recordBundleReward(GROUP, ME, true, SIGS, { txid: TXID }, NET, SNAP, TXID, 0, false))
            .to.equal(null);
        expect(pub.rewardCalls, 'the unproven local reward stays absent').to.deep.equal([]);
        expect(onlyEntry(pub).txid, 'the mined-anchor attestation remains deferred').to.equal(TXID);
        expect(pub.rpcCalls).to.equal(0);
    });

    it('preserves the legacy hub-local reward below the activation height', async function () {
        const prior = arMod.ANCHOR_REWARD_ACTIVATION.regtest;
        arMod.ANCHOR_REWARD_ACTIVATION.regtest = SNAP + 1;
        try {
            const pub = makePub(() => { throw new Error('a fresh send must not look ownership up'); });
            await pub.recordBundleReward(GROUP, ME, true, SIGS, { txid: TXID }, NET, SNAP, TXID, 0, false);
            expect(pub.rewardCalls, 'the legacy local reward remains unchanged').to.have.length(1);
            expect(onlyEntry(pub).txid, 'the legacy attestation remains deferred').to.equal(TXID);
        } finally {
            arMod.ANCHOR_REWARD_ACTIVATION.regtest = prior;
        }
    });
}

function registerSkippedAdoptionCases() {
    for (let version of [0, 3]) {
        it("records nothing when the adopted v" + version + " bundle is a peer's", async function () {
            let pub = makePub({ exists: true, truncated: false, anchors: [anchorRow(version, { publisher: OTHER })] });
            expect(await adopt(pub, true, version)).to.equal('peer');
            expect(pub._deferredRewardAttest.size).to.equal(0);
            expect(pub.rewardCalls.length).to.equal(0);
        });
    }

    it('records nothing, and counts it, when the ownership lookup fails', async function () {
        let pub = makePub(() => { throw new Error('indexer down'); });
        expect(await adopt(pub, true, 0)).to.equal('undetermined');
        expect(pub._deferredRewardAttest.size).to.equal(0);
        expect(pub.rewardCalls.length).to.equal(0);
        expect(pub._adoptedOwnershipUndetermined).to.equal(1);
    });

    it('records nothing when the indexer knows no anchor on the adopted txid', async function () {
        let pub = makePub({ exists: false });
        expect(await adopt(pub, true, 0)).to.equal('undetermined');
        expect(pub._deferredRewardAttest.size).to.equal(0);
        expect(pub.rewardCalls.length).to.equal(0);
    });

    it('skips the lookup entirely for an unattested adoption', async function () {
        let pub = makePub({ exists: true, truncated: false, anchors: [anchorRow(0)] });
        expect(await adopt(pub, false, 0)).to.equal('undetermined');
        expect(pub.rpcCalls).to.equal(0);
        expect(pub._deferredRewardAttest.size).to.equal(0);
        expect(pub.rewardCalls.length).to.equal(0);
    });
}

// The ownership lookup sits between the stamp and the BUNDLE_DONE announcement, so a
// failing lookup must never stop peers from hearing the bundle is anchored.
function registerPublishStampCases() {
    it('reports a lost stamp when any fresh bundle section is already owned', async function () {
        const pub = makePub({ exists: true });
        let updates = 0;
        pub.markAnchorSent = async () => {};
        pub.db = {
            updateStateCheckpoint: async () => ({ affectedRows: updates++ === 0 ? 1 : 0 })
        };
        const group = [GROUP[0], Object.assign({}, GROUP[0], { chain: 'LTC', block_index: 495 })];
        const anchored = [];

        expect(await pub.stampBundleSections(group, TXID, anchored)).to.equal(false);
        expect(anchored).to.have.length(2);
    });

    it('announces BUNDLE_DONE for an adopted bundle even when the ownership lookup fails', async function () {
        let pub = makePub(() => { throw new Error('indexer down'); });
        let announced = 0;
        pub.identity = { getPubkeyHex: () => ME };
        pub.bundlePublisherOrder = async () => [ME];
        pub.standsDownFromBundle = () => false;
        pub.bundleHeldByIntent = async () => false;
        pub.collectBundleAttestation = async () => ({ attested: true, attestSigs: SIGS });
        pub.buildBundleWire = () => 'wire';
        pub.sendBundle = async () => ({ exists: true, txid: TXID });
        pub.stampBundleSections = async () => {};
        pub.completeFoldArchive = async () => {};
        pub.noteBundlePublished = () => {};
        pub.announceBundleDone = () => { announced++; };
        pub.adoptedBundleOwnership = async () => { throw new Error('ownership check blew up'); };
        await pub.publishBundle({}, 'regtest', GROUP, SNAP, false, [], { rows: 0 }, null);
        expect(announced, 'peers still hear the bundle is anchored').to.equal(1);
        expect(pub._deferredRewardAttest.size).to.equal(0);
    });
}

function registerPublishRewardCases() {
    it('stamps an adopted reward with the mined bundle version', async function () {
        let pub = makePub({ exists: true });
        let recordedVersion = null;
        pub.identity = { getPubkeyHex: () => ME };
        pub.bundlePublisherOrder = async () => [ME];
        pub.standsDownFromBundle = () => false;
        pub.bundleHeldByIntent = async () => false;
        pub.collectBundleAttestation = async () => ({ attested: true, attestSigs: SIGS });
        pub.buildBundleWire = () => 'wire';
        pub.sendBundle = async () => ({ exists: true, txid: TXID, version: 3 });
        pub.stampBundleSections = async () => {};
        pub.completeFoldArchive = async () => {};
        pub.noteBundlePublished = () => {};
        pub.announceBundleDone = () => {};
        pub.recordBundleReward = async (...args) => { recordedVersion = args[8]; return 'ours'; };
        await pub.publishBundle({}, 'regtest', GROUP, SNAP, false, [], { rows: 0 }, null);
        expect(recordedVersion).to.equal(3);
    });

    it('passes lost section ownership from stamping to fresh reward recording', async function () {
        const pub = makePub({ exists: true });
        let stampedAllSections = null;
        pub.identity = { getPubkeyHex: () => ME };
        pub.bundlePublisherOrder = async () => [ME];
        pub.standsDownFromBundle = () => false;
        pub.bundleHeldByIntent = async () => false;
        pub.collectBundleAttestation = async () => ({ attested: true, attestSigs: SIGS });
        pub.buildBundleWire = () => 'wire';
        pub.sendBundle = async () => ({ txid: TXID });
        pub.notePendingConfirmation = () => {};
        pub.stampBundleSections = async () => false;
        pub.completeFoldArchive = async () => {};
        pub.noteBundlePublished = () => {};
        pub.announceBundleDone = () => {};
        pub.recordBundleReward = async (...args) => { stampedAllSections = args[9]; return null; };

        await pub.publishBundle({}, 'regtest', GROUP, SNAP, false, [], { rows: 0 }, null);

        expect(stampedAllSections).to.equal(false);
    });
}
