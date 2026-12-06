'use strict';

// Copyright © 2025–2026 Dankest, LLC
// SPDX-License-Identifier: AGPL-3.0-or-later

const sinon = require('sinon');
const { expect } = require('chai');
const proxyquire = require('proxyquire').noPreserveCache();

function attachWith(feedKey) {
    let captured;
    class CatchupStub {
        constructor(opts) { captured = opts; }
        async start() {}
        async run() {}
        async fetchPage() {}
        storeRow() {}
    }
    const Sampling = proxyquire('../../../../../src/peers/hub_db/admission_sampling.js', {
        '../../config': { HUB_API_KEY: 'bulk-secret', HUB_FEED_API_KEY: feedKey },
        './peer_catchup.js': CatchupStub
    });
    const sampling = new Sampling();
    sampling.db = {};
    sampling.admissionSampleMs = 60000;
    sampling.sampleAdmission = sinon.stub().resolves();
    sampling.attachAdmissionSource({ peerManager: {}, network: 'regtest' });
    clearInterval(sampling._admissionTimer);
    return captured;
}

describe('Hub DB peer catch-up credentials', function () {
    it('never falls back to the local write key', function () {
        expect(attachWith('').feedKey).to.equal('');
        expect(attachWith('feed-secret').feedKey).to.equal('feed-secret');
    });

    it('tells catch-up when it withheld the local write key', function () {
        expect(attachWith('').feedKey).to.equal('');
        expect(attachWith('').feedKey).not.to.equal('bulk-secret');
    });
});
