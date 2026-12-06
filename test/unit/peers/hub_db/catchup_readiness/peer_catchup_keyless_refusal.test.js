'use strict';

// Copyright © 2025-2026 Dankest, LLC
// SPDX-License-Identifier: AGPL-3.0-or-later

const { expect } = require('chai');
const sinon = require('sinon');
const { EventEmitter } = require('events');
const HubDbPeerCatchup = require('../../../../../src/peers/hub_db/peer_catchup.js');
const HubDbAdmissionSampling = require('../../../../../src/peers/hub_db/admission_sampling.js');

const PEERS = { 'ws://a.example:1': 'v1', 'ws://b.example:1': 'v2' };

function refused(statusCode) {
    const err = new Error('Snapshot request returned HTTP ' + statusCode);
    err.statusCode = statusCode;
    return err;
}

// Builds a catch-up whose peers answer each page with the error `answers` names for their URL.
function make(extra, answers) {
    const logger = { warn: sinon.stub(), error: sinon.stub() };
    const pm = new EventEmitter();
    pm.peers = new Map();
    pm.validatorPubkeys = new Map();
    pm.effectiveSignerSet = new Set(['aa']);
    for (const url of Object.keys(answers)) {
        pm.peers.set(url, { state: 'open', validatorAddr: PEERS[url], signing_pubkey: 'AA' });
    }
    const catchup = new HubDbPeerCatchup(Object.assign({
        db: {}, peerManager: pm, tables: ['state_checkpoints'], logger, bootGraceMs: 0,
        getVerifier: () => async () => true, hasRow: async () => false,
        storeRow: async () => ({ affectedRows: 1 }), pageSize: 10, warnIntervalMs: 60000
    }, extra));
    catchup.fetchPage = async (peer) => { throw answers[peer]; };
    return catchup;
}

// The heights every carrier publishes, read through the same accessor the heartbeat uses.
function publishedHeights(catchup) {
    const sampling = new HubDbAdmissionSampling();
    sampling._admissionHub = { peerCatchup: catchup };
    sampling.admissionWatermark = { heights: () => ({ price_snapshots: { BTC: 10 } }) };
    return sampling.admissionHeights();
}

describe('hub DB peer catch-up without a feed key', function () {
    afterEach(function () { sinon.restore(); });

    it('keeps admission frozen when every peer refuses the keyless request', async function () {
        const catchup = make({ feedKey: '' },
            { 'ws://a.example:1': refused(401), 'ws://b.example:1': refused(403) });
        await catchup.run();
        expect(publishedHeights(catchup)).to.deep.equal({});
        expect(catchup.getStats()).to.include({ caught_up: false, ungated: false });
        expect(catchup.lastUsablePeerCount).to.equal(2);
        await catchup.run();
        expect(publishedHeights(catchup)).to.deep.equal({});
        expect(catchup.lastUsablePeerCount).to.equal(2);
    });

    it('keeps admission frozen when a configured feed key is refused', async function () {
        const catchup = make({ feedKey: 'feed-secret' },
            { 'ws://a.example:1': refused(401) });
        await catchup.run();
        expect(catchup.lastUsablePeerCount).to.equal(1);
        expect(catchup.isCaughtUp()).to.equal(false);
        expect(publishedHeights(catchup)).to.deep.equal({});
    });

    it('keeps the existing ungated posture only when no signer peer is fetchable', async function () {
        const catchup = make({ feedKey: '' }, {});
        await catchup.run();
        expect(catchup.lastUsablePeerCount).to.equal(0);
        expect(catchup.getStats()).to.include({ caught_up: true, ungated: true });
        expect(publishedHeights(catchup)).to.deep.equal({ price_snapshots: { BTC: 10 } });
    });
});
