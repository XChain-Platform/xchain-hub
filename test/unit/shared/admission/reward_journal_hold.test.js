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
// The reward watermark while the publisher's journal is unread: the saved entries are open
// rounds nobody has counted yet, so the entry stays where it was, and follows the BTC tip at the
// maturity distance so that a journal which is never read cannot stall an indexer.

const { expect } = require('chai');
const sinon      = require('sinon');
const proxyquire = require('proxyquire');
const arMod      = require('../../../../src/consensus/gates/anchor_reward_gate.js');
const HubDbBroadcaster = proxyquire('../../../../src/peers/hub_db_broadcaster.js', { ws: { OPEN: 1 } });
const F          = require('../../../helpers/reward_relay_federation.js');

const { AdmissionHeightWatermark } = HubDbBroadcaster;
const { SNAPSHOT } = F;
const MATURITY  = arMod.ANCHOR_REWARD_MIRROR_MATURITY;
const WINDOW_MS = 100000;
const LAST      = SNAPSHOT - 1;      // what the hub published while its queue held SNAPSHOT

// A restarted hub: a reward at SNAPSHOT saved in the journal, and `saved` as its stored heights.
async function restartedHub(saved) {
    const fed = F.makeFederation();
    await fed.pub.deferRewardAttestation(F.localEntry(fed, F.GENUINE_TXID));
    F.startHub(fed);
    const b = new HubDbBroadcaster({}, { doQuery: async () => [],
        getAdmissionWatermarkFloor: async () => { if (saved === null) throw new Error('read failed'); return saved; },
        saveAdmissionWatermarkFloor: async () => 1 });
    b.admissionWatermark = new AdmissionHeightWatermark({ ANCHOR_ROUND_TIMEOUT_MS: WINDOW_MS });
    fed.tip = SNAPSHOT + 10;
    b._admissionHub = { network: 'regtest', stateAnchorPublisher: fed.pub,
        resolveAdmissionTips: async () => ({ BTC: fed.tip }) };
    fed.entry = async () => { await b.sampleAdmission(); return (b.admissionHeights().anchor_reward_attestations || {}).BTC; };
    return fed;
}

const saved = { anchor_reward_attestations: { BTC: LAST } };

describe('reward watermark: the journal of saved rewards is unread', () => {
    let clock;
    beforeEach(() => {
        sinon.stub(arMod, 'isAnchorRewardDeriveActive').returns(true);
        clock = sinon.useFakeTimers({ now: Date.now(), toFake: ['Date'] });
    });
    afterEach(() => sinon.restore());

    // Let the observed tip age past the round window, which is when the entry would advance.
    async function settle(fed, tip) {
        fed.tip = tip;
        await fed.entry();
        clock.tick(WINDOW_MS + 1);
        return fed.entry();
    }

    it('stays at its last value until the journal is read, then the saved entry holds it', async () => {
        const fed = await restartedHub(saved);
        fed.store.beforeRead = async () => { throw new Error('read failed'); };
        await fed.pub.restoreDeferredRewardAttest();
        expect(await settle(fed, SNAPSHOT + 10)).to.equal(LAST);
        expect(await settle(fed, SNAPSHOT + 20)).to.equal(LAST);
        fed.store.beforeRead = null;
        await fed.pub.restoreDeferredRewardAttest();
        expect(fed.pub.deferredRewardAttestFloor()).to.equal(SNAPSHOT);
        expect(await fed.entry()).to.equal(LAST);
    });

    it('is released by the first successful read when nothing was saved', async () => {
        const fed = await restartedHub(saved);
        fed.store.state.clear();
        expect(await settle(fed, SNAPSHOT + 10)).to.equal(LAST);
        await fed.pub.restoreDeferredRewardAttest();
        expect(await fed.entry()).to.equal(SNAPSHOT + 9);
    });

    it('never keeps an indexer waiting when the journal is never read', async () => {
        const fed = await restartedHub(saved);
        for (const tip of [LAST + MATURITY, LAST + MATURITY + 1, LAST + 3 * MATURITY])
            expect(await settle(fed, tip), 'an indexer at ' + tip).to.equal(tip - MATURITY);
    });

    it('is withheld, not guessed, when there is no last value, under the same bound', async () => {
        const fed = await restartedHub(null);
        expect(await settle(fed, MATURITY - 1)).to.equal(undefined);
        expect(await settle(fed, SNAPSHOT + MATURITY + 10)).to.equal(SNAPSHOT + 10);
    });

    it('is not held by a disabled publisher, which never reads its journal', async () => {
        const fed = await restartedHub(saved);
        fed.pub.enabled = false;
        expect(await settle(fed, SNAPSHOT + 10)).to.equal(SNAPSHOT + 9);
    });
});
