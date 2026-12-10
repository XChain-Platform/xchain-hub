/*********************************************************************
 *
 * Copyright © 2025-2026 Dankest, LLC
 * Based on XChain Platform by Dankest, LLC - https://dankest.llc
 *
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * This file is part of XChain Platform. Licensed under the GNU Affero
 * General Public License v3.0 or later; see LICENSE.md. A commercial
 * license (without AGPL source-disclosure terms) is available -
 * contact legal@dankest.llc.
 *
 ********************************************************************/



// The capability coverage advertisement on a live connection: every heartbeat carries
// `capability_coverage: 1` with the hub BTC tip, a heartbeat without it withdraws it, the
// hub's stall bound withdraws a mark that cannot move, and what a pass counts as resolved.

const sinon      = require('sinon');
const { expect } = require('chai');
const { state, PEERS, makeAggregator, makeBroadcaster, published, passes, heartbeat,
        readyFrame, useCoverageFixture } = require('../../../helpers/capability_coverage_fixture.js');

// The advertisement on a live connection: every heartbeat carries it with the BTC tip,
// and withdraws it when the hub can no longer reach or move a mark.
function registerHeartbeatTests(made) {
    it('E2: the ready frame and every heartbeat carry the hub BTC tip beside the flag', async function () {
        const { hub } = makeAggregator();
        const b = made(makeBroadcaster(hub));
        const ready = await readyFrame(b);
        expect(ready.btc_tip).to.equal(state.tip);
        state.tip = 1007;
        await b.sampleAdmission();
        const beat = heartbeat(b);
        expect(beat.capability_coverage).to.equal(1);
        expect(beat.btc_tip).to.equal(1007);
    });

    it('E3: a heartbeat without the flag withdraws it once the hub stops advertising', async function () {
        const { hub } = makeAggregator({ peers: 'unserved' });
        const b = made(makeBroadcaster(hub));
        expect(heartbeat(b)).to.not.have.property('capability_coverage');
        expect(heartbeat(b)).to.not.have.property('btc_tip');
        hub.peerCatchup = PEERS.grace();
        expect(heartbeat(b).capability_coverage).to.equal(1);
        hub.peerCatchup = PEERS.unserved();
        expect(heartbeat(b)).to.not.have.property('capability_coverage');
    });

    it('a peerless hub that derives coverage itself advertises, and seeds on its first pass', async function () {
        for (const peers of ['none', 'ungated']) {
            const { agg, hub } = makeAggregator({ peers });
            const b = made(makeBroadcaster(hub));
            expect((await readyFrame(b)).capability_coverage, peers).to.equal(1);
            expect(published(b), peers).to.equal(null);
            await passes(agg, 6);
            expect(published(b), peers).to.equal(state.tip);
            expect(heartbeat(b).capability_coverage, peers).to.equal(1);
        }
    });
}

// The tip that rides beside the flag: refreshed off each heartbeat, and never lowered or
// zeroed by a failed read.
function registerTipTests(made) {
    it('a heartbeat refreshes the tip itself, so the next one carries a new block without waiting for a sample', async function () {
        const { hub } = makeAggregator();
        const b = made(makeBroadcaster(hub));
        await readyFrame(b);
        state.tip = 1001;
        heartbeat(b);
        await b._capTipRefresh;
        expect(heartbeat(b).btc_tip).to.equal(1001);
    });

    it('a null tip read keeps the last good tip on the heartbeat, never zero', async function () {
        const { hub } = makeAggregator();
        const b = made(makeBroadcaster(hub));
        await readyFrame(b);
        state.pushed = false;
        state.tip = 1005;
        await b.sampleAdmission();
        expect(heartbeat(b).btc_tip).to.equal(1000);
    });

    it('a hub that has never read a tip sends the flag with no btc_tip', async function () {
        state.pushed = false;
        const { hub } = makeAggregator();
        const ready = await readyFrame(made(makeBroadcaster(hub)));
        expect(ready.capability_coverage).to.equal(1);
        expect(ready).to.not.have.property('btc_tip');
    });
}

// The hub-side bound on a hold: a mark that cannot move withdraws the advertisement.
function registerStallTests(made) {
    it('the hub withdraws a stuck advertisement after its stall bound and says so loudly', async function () {
        const error = sinon.stub(require('../../../../src/observability').getLogger(), 'error');
        const { agg, hub } = makeAggregator({ fail: new Set([995]) });
        const b = made(makeBroadcaster(hub));
        await passes(agg, 6);
        expect(heartbeat(b).capability_coverage).to.equal(1);
        agg._capCoverageProgressAt = Date.now() - 3 * 3600 * 1000;
        expect(heartbeat(b)).to.not.have.property('capability_coverage');
        expect(error.getCalls().map(c => String(c.args[0])).join('\n')).to.contain('withdrawing');
    });

    it('a mark at the tip through a long gap between blocks is not a stall when the next block lands', async function () {
        const { agg, hub } = makeAggregator();
        const b = made(makeBroadcaster(hub));
        await passes(agg, 6);
        expect(published(b)).to.equal(state.tip);
        agg._capCoverageProgressAt = Date.now() - 3 * 3600 * 1000;
        agg.noteCapabilityBtcTip(state.tip + 1);
        expect(heartbeat(b).capability_coverage).to.equal(1);
    });

    it('the hub withdraws the advertisement of a mark that never seeded after its stall bound', async function () {
        sinon.stub(require('../../../../src/observability').getLogger(), 'error');
        const { agg, hub } = makeAggregator({ peers: 'pending' });
        const b = made(makeBroadcaster(hub));
        await passes(agg, 2);
        expect(heartbeat(b).capability_coverage).to.equal(1);
        agg._capCoverageProgressAt = Date.now() - 3 * 3600 * 1000;
        expect(heartbeat(b)).to.not.have.property('capability_coverage');
        hub.peerCatchup = PEERS.seeded();
        await passes(agg, 1);
        expect(heartbeat(b).capability_coverage).to.equal(1);
    });
}

// What counts as resolved for the mark, and what seeds it.
function registerResolutionTests(made) {
    it('E5: a truncated set counts as resolved and does not pin the mark', async function () {
        const { agg, hub } = makeAggregator({ truncate: new Set([995]) });
        const b = made(makeBroadcaster(hub));
        await passes(agg, 6);
        expect(published(b)).to.equal(state.tip);
    });

    it('a pass that resolved nothing seeds and stores no mark', async function () {
        sinon.stub(require('../../../../src/observability').getLogger(), 'warn');
        const fail = new Set(Array.from({ length: 20 }, (_, i) => 990 + i));
        const { agg, hub, opts } = makeAggregator({ peers: 'none', fail });
        const b = made(makeBroadcaster(hub));
        await passes(agg, 6);
        expect(published(b)).to.equal(null);
        expect(opts.saves).to.deep.equal([]);
        fail.clear();
        await passes(agg, 6);
        expect(published(b)).to.equal(state.tip);
    });

    it('a truncated set outside the coverage pair is still retried each pass', async function () {
        const { agg } = makeAggregator({ truncate: new Set([995]) });
        await passes(agg, 6);
        const res = await agg.runPriceCapabilityDerivation();
        expect(res.byCapability.cross_chain.failed).to.equal(1);
        expect(res.byCapability.price.failed).to.equal(0);
        expect(res.byCapability.attestation.failed).to.equal(0);
    });
}

describe('capability coverage on a live connection', function () {
    const track = useCoverageFixture();
    describe('the heartbeat', function () { registerHeartbeatTests(track); });
    describe('the BTC tip', function () { registerTipTests(track); });
    describe('the stall bound', function () { registerStallTests(track); });
    describe('what counts as resolved', function () { registerResolutionTests(track); });
});
