'use strict';

// Copyright © 2025-2026 Dankest, LLC
// SPDX-License-Identifier: AGPL-3.0-or-later

const { expect } = require('chai');
const sinon = require('sinon');
const StateAnchorPublisher = require('../../../../../src/anchor/publisher');
const ValidatorIdentity = require('../../../../../src/validators/identity');
const { getLogger } = require('../../../../../src/observability');

function buildPub(){
    const identity = new ValidatorIdentity('11'.repeat(32));
    const hub = {
        db: { async doQuery(){ return []; } },
        network: 'regtest',
        capabilitySnapshot: null,
        capabilityRegistry: null,
        getIdentity: () => identity,
        getPeerManager: () => ({ broadcast(){}, on(){}, removeListener(){} }),
        p2pConfig: {},
        resolveBtcLatestBlock: async () => 100
    };
    return new StateAnchorPublisher(hub);
}

describe('StateAnchorPublisher stale flush latch alert', function () {
    it('alerts once while later ticks keep skipping a never-settling flush', async function () {
        const pub = buildPub();
        const error = sinon.stub(getLogger(), 'error');
        pub.intervalMs = 10;
        pub.drainDeferredAnnouncements = () => new Promise(() => {});

        try {
            expect(pub.getAnchorStats().flushInFlightAgeMs).to.equal(null);
            expect(pub.getAnchorStats().staleFlushLatchAlerts).to.equal(0);
            pub.flush();
            pub._flushStartedAt = Date.now() - (pub.intervalMs * 2) - 1;

            const firstSkip = await pub.flush();
            const secondSkip = await pub.flush();

            expect(firstSkip.skipped).to.equal('already_flushing');
            expect(secondSkip.skipped).to.equal('already_flushing');
            expect(error.callCount).to.equal(1);
            expect(error.firstCall.args[0]).to.include('stale flush latch');

            const stats = pub.getAnchorStats();
            expect(stats.flushInFlight).to.equal(true);
            expect(stats.flushInFlightAgeMs).to.be.at.least(pub.intervalMs * 2);
            expect(stats.staleFlushLatchAlerts).to.equal(1);
            expect(stats.flushesSkippedInFlight).to.equal(2);
            expect(pub._flushing).to.equal(true);
        } finally {
            error.restore();
        }
    });
});
