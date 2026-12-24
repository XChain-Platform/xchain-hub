'use strict';

// Copyright © 2025-2026 Dankest, LLC
// Based on XChain Platform by Dankest, LLC - https://dankest.llc
//
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// This file is part of XChain Platform. Licensed under the GNU Affero
// General Public License v3.0 or later; see LICENSE.md. A commercial
// license (without AGPL source-disclosure terms) is available -
// contact legal@dankest.llc.
//
// What one hostile oracle_publish member can do to the deferred reward queue by
// replaying a genuine XANCPUB quorum with invented anchor txids. Every message
// enters through handleRewardAttestation, so each one passes the real signature,
// local-row and quorum checks first.

const { expect }           = require('chai');
const sinon                = require('sinon');
const StateAnchorPublisher = require('../../../../../src/anchor/publisher');
const ValidatorIdentity    = require('../../../../../src/validators/identity');
const arMod                = require('../../../../../src/consensus/gates/anchor_reward_gate.js');
const { AdmissionHeightWatermark } = require('../../../../../src/peers/hub_db/admission_height_watermark.js');
const HubDbAdmissionSampling = require('../../../../../src/peers/hub_db/admission_sampling.js');
const { resetRoundCadence } = require('../../../../../src/oracle/round_cadence.js');
const { DB_METHODS }       = require('../../../../helpers/mockHub.js');
const { CP_ROW }           = require('../../../../helpers/anchor_mesh.js');

const HONEST_TXID = 'ab'.repeat(32);
const SNAPSHOT    = CP_ROW.snapshot_block;
const MATURITY    = arMod.ANCHOR_REWARD_MIRROR_MATURITY;

const newIdentity = () => new ValidatorIdentity(ValidatorIdentity.generate().privkeyHex);
const keyOf       = identity => identity.getPubkeyHex().toLowerCase();
const inventedTxid = n => n.toString(16).padStart(64, '0');

function makeStore() {
    return { state: new Map(), inserts: [] };
}

function makeDb(store) {
    return { ...DB_METHODS,
        async doQuery(sql, params) {
            if (sql.startsWith('INSERT INTO consensus_state')) store.state.set(params[0], params[1]);
            else if (sql.startsWith('DELETE FROM consensus_state')) store.state.delete(params[0]);
            else if (sql.startsWith('SELECT key_name, value FROM consensus_state WHERE key_name LIKE'))
                return [...store.state].map(([k, v]) => ({ key_name: k, value: v }));
            else if (sql.startsWith('SELECT * FROM state_checkpoints'))
                return [Object.assign({}, CP_ROW, { anchor_txid: HONEST_TXID })];
            else if (sql.startsWith('SELECT MAX(snapshot_block)')) return [{ last_block: SNAPSHOT }];
            else if (sql.startsWith('INSERT IGNORE INTO anchor_reward_attestations')) store.inserts.push(params);
            else if (sql.startsWith('SELECT')) return [];
            return { affectedRows: 1 };
        }
    };
}

// The receiving hub, with its own key, one honest member and one hostile member in the set.
function makeFederation(store = makeStore(), self = newIdentity(), honest = newIdentity(), hostile = newIdentity()) {
    const pub = new StateAnchorPublisher({ db: makeDb(store), getIdentity: () => null });
    pub.identity          = self;
    pub.peerManager       = { broadcast: () => {}, on: () => {} };
    pub.indexers.DOGE     = { url: 'http://doge.indexer.invalid', key: '' };
    pub.dogeConfirmations = 60;
    pub.network           = CP_ROW.network;
    pub.announceQueueMax  = 5;
    pub.resolveCapabilitySet = async () =>
        [self, honest, hostile].map(id => ({ pubkey: keyOf(id), source: keyOf(id), amount: '1' }));
    return { pub, store, self, honest, hostile };
}

// One relayed reward: attested by the whole set, and signed for transport by `sender`.
function relay(fed, sender, over) {
    const d = Object.assign({
        chain: CP_ROW.chain, network: CP_ROW.network, reward_type: 'anchor_archive', round_reference: 42,
        snapshot_block: SNAPSHOT, publisher: keyOf(fed.honest), doge_anchor_txid: HONEST_TXID, anchor_version: 1,
        block_index: CP_ROW.block_index, checkpoint_seq: CP_ROW.checkpoint_seq
    }, over || {});
    const at = { network: d.network, snapshot_block: d.snapshot_block };
    const canonical = d.reward_type === 'anchor_archive'
        ? fed.pub.archiveAttestationCanonical(at, d.round_reference, d.publisher)
        : fed.pub.attestationCanonical(at, d.publisher);
    d.attest_sigs = [fed.self, fed.honest, fed.hostile].map(id => ({ pubkey: keyOf(id), sig: id.sign(canonical) }));
    d.sig_pubkey  = keyOf(sender);
    d.sig         = sender.sign(fed.pub.rewardFederationCanonical(d));
    return fed.pub.handleRewardAttestation({ data: d });
}

const BUNDLE = { reward_type: 'anchor_bundle', round_reference: SNAPSHOT, anchor_version: 0 };

async function flood(fed, count) {
    for (let n = 1; n <= count; n++) await relay(fed, fed.hostile, { doge_anchor_txid: inventedTxid(n) });
}

const queuedTxids = pub => [...pub._deferredRewardAttest.values()].map(e => e.txid);

function localEntry(fed, txid) {
    return {
        chain: CP_ROW.chain, network: CP_ROW.network, blockIndex: CP_ROW.block_index,
        checkpointSeq: CP_ROW.checkpoint_seq, txid: txid, anchorVersion: 0, rewardType: 'anchor_bundle',
        roundReference: SNAPSHOT, snapshotBlock: SNAPSHOT, publisher: keyOf(fed.self),
        attestSigs: [{ pubkey: keyOf(fed.self), sig: 'ef'.repeat(64) }], federate: true
    };
}

describe('StateAnchorPublisher: relayed rewards share the deferred queue', () => {
    beforeEach(() => sinon.stub(arMod, 'isAnchorRewardDeriveActive').returns(true));
    afterEach(() => sinon.restore());

    it('refuses an invented txid on a bundle reward, whose txid the local checkpoint row binds', async () => {
        const fed = makeFederation();
        await relay(fed, fed.hostile, { ...BUNDLE, doge_anchor_txid: inventedTxid(1) });
        expect(fed.pub._deferredRewardAttest.size).to.equal(0);
        await relay(fed, fed.honest, BUNDLE);
        expect(queuedTxids(fed.pub), 'the stamped txid still queues').to.deep.equal([HONEST_TXID]);
    });

    it('admits an honest relay after one member filled the queue with invented txids', async () => {
        const fed = makeFederation();
        await flood(fed, 9);
        expect(fed.pub._deferredRewardAttest.size, 'the queue stays bounded').to.equal(5);
        await relay(fed, fed.honest, BUNDLE);
        expect(queuedTxids(fed.pub), 'the honest reward has a slot').to.include(HONEST_TXID);
        expect(fed.pub._deferredRewardAttest.size).to.equal(5);
    });

    it('writes that honest reward once its anchor is proven', async () => {
        const fed = makeFederation();
        await flood(fed, 9);
        await relay(fed, fed.honest, BUNDLE);
        fed.pub.verifyAnchorOnChain = async (_row, want) => (want.txid === HONEST_TXID ? 'verified' : 'absent');
        fed.pub.drainBindingVerdict = async () => 'verified';
        await fed.pub.drainDeferredRewardAttest();
        expect(fed.store.inserts.map(p => p[8])).to.deep.equal([HONEST_TXID]);
    });
});

describe('StateAnchorPublisher: an honest relay survives a flood and a local publish', () => {
    beforeEach(() => sinon.stub(arMod, 'isAnchorRewardDeriveActive').returns(true));
    afterEach(() => sinon.restore());

    it('keeps an honest relay that arrived before the flood, local publishes included', async () => {
        const fed = makeFederation();
        await relay(fed, fed.honest, BUNDLE);
        await flood(fed, 9);
        expect(queuedTxids(fed.pub)).to.include(HONEST_TXID);
        fed.pub.deferRewardAttestation(localEntry(fed, 'cd'.repeat(32)));
        expect(queuedTxids(fed.pub), 'the local publish displaces the flooding member').to.include(HONEST_TXID);
        expect(queuedTxids(fed.pub)).to.include('cd'.repeat(32));
    });

    it('gives an entry the hostile member relayed first back to its publisher', async () => {
        const fed = makeFederation();
        await relay(fed, fed.hostile, BUNDLE);
        await relay(fed, fed.honest, BUNDLE);
        await flood(fed, 9);
        fed.pub.deferRewardAttestation(localEntry(fed, 'cd'.repeat(32)));
        expect(queuedTxids(fed.pub)).to.include(HONEST_TXID);
    });

    it('still knows who relayed each entry after a restart', async () => {
        const fed = makeFederation();
        await relay(fed, fed.honest, BUNDLE);
        await flood(fed, 9);
        await Promise.all(fed.pub.rewardJournalWrites().values());
        const after = makeFederation(fed.store, fed.self, fed.honest, fed.hostile);
        await after.pub.restoreDeferredRewardAttest();
        after.pub.deferRewardAttestation(localEntry(after, 'cd'.repeat(32)));
        expect(queuedTxids(after.pub)).to.include(HONEST_TXID);
    });
});

describe('StateAnchorPublisher: a relayed reward holds the reward watermark only until its derive height', () => {
    beforeEach(() => sinon.stub(arMod, 'isAnchorRewardDeriveActive').returns(true));
    afterEach(() => { sinon.restore(); resetRoundCadence(); });

    it('holds the watermark below the snapshot while the derive height is ahead of the tip', async () => {
        const fed = makeFederation();
        await flood(fed, 1);
        const now = Date.now();
        expect(fed.pub.deferredRewardAttestFloor(now, SNAPSHOT + MATURITY - 1)).to.equal(SNAPSHOT);
        expect(fed.pub.deferredRewardAttestFloor(now, null), 'an unknown tip keeps the hold').to.equal(SNAPSHOT);
    });

    it('cannot be held past the derive height by re-queuing a new txid at each expiry', async () => {
        const fed = makeFederation();
        const clock = sinon.useFakeTimers({ now: Date.now(), toFake: ['Date'] });
        fed.pub.verifyAnchorOnChain = async () => 'absent';
        for (let n = 1; n <= 6; n++) {
            await relay(fed, fed.hostile, { doge_anchor_txid: inventedTxid(n) });
            expect(fed.pub._deferredRewardAttest.size, 'pass ' + n + ' is queued afresh').to.equal(1);
            expect(fed.pub.deferredRewardAttestFloor(undefined, SNAPSHOT + MATURITY), 'pass ' + n).to.equal(null);
            clock.tick(fed.pub.announceRetryTtlMs + 1);
            await fed.pub.drainDeferredRewardAttest();
        }
    });

    it('still writes a relayed reward whose hold has lapsed', async () => {
        const fed = makeFederation();
        await relay(fed, fed.honest, BUNDLE);
        expect(fed.pub.deferredRewardAttestFloor(undefined, SNAPSHOT + MATURITY)).to.equal(null);
        fed.pub.verifyAnchorOnChain = async () => 'verified';
        fed.pub.drainBindingVerdict = async () => 'verified';
        await fed.pub.drainDeferredRewardAttest();
        expect(fed.store.inserts.map(p => p[8])).to.deep.equal([HONEST_TXID]);
    });

    it('leaves the hold of a reward this hub published unchanged', () => {
        const fed = makeFederation();
        fed.pub.deferRewardAttestation(localEntry(fed, HONEST_TXID));
        expect(fed.pub.deferredRewardAttestFloor(undefined, SNAPSHOT + 10 * MATURITY)).to.equal(SNAPSHOT);
    });

    it('publishes a watermark that certifies every block up to the tip while the attack runs', async () => {
        const fed = makeFederation();
        await flood(fed, 3);
        const tip = SNAPSHOT + MATURITY + 500;
        const sampler = new HubDbAdmissionSampling();
        sampler.admissionWatermark = new AdmissionHeightWatermark({ HUB_NETWORK: 'regtest' });
        sampler.admissionWatermark.observeTip('BTC', tip, Date.now() - 24 * 3600 * 1000);
        sampler._admissionFloorLoaded = true;
        sampler.sampleLanding = async () => {};
        sampler._admissionHub = { network: 'regtest', stateAnchorPublisher: fed.pub };
        await sampler.sampleAdmission();
        const claimed = sampler.admissionWatermark.heights().anchor_reward_attestations;
        expect(claimed).to.deep.equal({ BTC: tip - 1 });
        expect(claimed.BTC).to.be.at.least(tip - MATURITY);
    });
});
