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



// The capability coverage watermark: heights.capability_snapshots.BTC, the height through
// which this hub holds every `attestation` and `price` snapshot, and the ready-frame
// `capability_coverage: 1` that tells an indexer to hold on it.

const sinon      = require('sinon');
const { expect } = require('chai');
const { state, PEERS, realCatchup, makeAggregator, makeBroadcaster, published, passes,
        readyFrame, useCoverageFixture } = require('../../../helpers/capability_coverage_fixture.js');

function registerAdvertisementTests(made) {
    it('P1: a fresh hub advertises capability_coverage: 1 and publishes no entry before its first pass', async function () {
        const { hub } = makeAggregator();
        const b = made(makeBroadcaster(hub));
        const ready = await readyFrame(b);
        expect(ready.capability_coverage).to.equal(1);
        expect(ready.heights).to.not.have.property('capability_snapshots');
        expect(published(b)).to.equal(null);
    });

    it('a hub whose usable peer refused capability_snapshots neither advertises nor publishes', async function () {
        const { agg, hub } = makeAggregator({ peers: 'unserved' });
        await passes(agg, 3);
        const b = made(makeBroadcaster(hub));
        expect(published(b)).to.equal(null);
        expect((await readyFrame(b)).capability_coverage).to.equal(undefined);
    });

    it('advertises during the catch-up boot grace, before any peer has connected', async function () {
        const { hub } = makeAggregator({ peers: 'grace' });
        expect((await readyFrame(made(makeBroadcaster(hub)))).capability_coverage).to.equal(1);
    });

    it('a peerless hub advertises once it has read a stored mark, and publishes that mark', async function () {
        const { agg, hub } = makeAggregator({ peers: 'none', stored: 950 });
        await agg.loadCapabilityCoverageMark();
        const b = made(makeBroadcaster(hub));
        expect((await readyFrame(b)).capability_coverage).to.equal(1);
        expect(published(b)).to.equal(950);
    });

    it('neither advertises nor publishes while derivation is switched off', async function () {
        const { agg, hub } = makeAggregator({ stored: 950 });
        await agg.loadCapabilityCoverageMark();
        process.env.HUB_PRICE_CAPABILITY_DERIVE = 'off';
        try {
            const b = made(makeBroadcaster(hub));
            expect((await readyFrame(b)).capability_coverage).to.equal(undefined);
            expect(published(b)).to.equal(null);
        } finally { delete process.env.HUB_PRICE_CAPABILITY_DERIVE; }
    });

    it('a relay never advertises', async function () {
        const { agg, hub } = makeAggregator({ stored: 950 });
        await agg.loadCapabilityCoverageMark();
        const b = made(makeBroadcaster(hub, true));
        expect((await readyFrame(b)).capability_coverage).to.equal(undefined);
    });
}

function registerEvidenceTests(made) {
    it('P2: a signing hub publishes no tip-trail value before it has resolved a height', function () {
        const { hub } = makeAggregator({ signing: true });
        expect(published(made(makeBroadcaster(hub)))).to.equal(null);
    });

    it('a signing hub derives the coverage pair itself, and only that pair', async function () {
        const { agg, hub } = makeAggregator({ signing: true });
        const res = await agg.runPriceCapabilityDerivation();
        expect(res.ran).to.equal(true);
        expect(res.capabilities).to.deep.equal(['price', 'attestation']);
        await passes(agg, 6);
        expect(published(made(makeBroadcaster(hub)))).to.equal(state.tip);
    });

    it('a cold hub claims nothing until a completed catch-up seeds it below its window', async function () {
        const { agg, hub } = makeAggregator({ peers: 'pending' });
        await passes(agg, 4);
        const b = made(makeBroadcaster(hub));
        expect(published(b)).to.equal(null);
        hub.peerCatchup = PEERS.seeded();
        await passes(agg, 1);
        expect(published(b)).to.equal(state.tip);
    });

    it('a real peer catch-up seeds the mark once its capability_snapshots walk completes', async function () {
        const { agg, hub } = makeAggregator({ peers: 'none' });
        hub.peerCatchup = realCatchup();
        const b = made(makeBroadcaster(hub));
        await passes(agg, 1);
        expect(published(b)).to.equal(null);
        await hub.peerCatchup.run();
        expect(hub.peerCatchup.tableCaughtUp('capability_snapshots')).to.equal(true);
        await passes(agg, 1);
        expect(published(b)).to.equal(state.tip);
    });
}

function registerHoldTests(made) {
    it('P3: a height that never resolved holds the mark after it ages out of the lookback window', async function () {
        const fail = new Set([995]);
        const { agg, hub } = makeAggregator({ fail });
        const b = made(makeBroadcaster(hub));
        await passes(agg, 6);
        expect(published(b)).to.equal(994);
        state.tip = 1020;
        await passes(agg, 10);
        expect(published(b)).to.equal(994);
        fail.clear();
        await passes(agg, 10);
        expect(published(b)).to.equal(1020);
    });

    it('a restart republishes the stored mark before any pass, and stores only a higher one', async function () {
        const { agg, hub, opts } = makeAggregator({ stored: 990 });
        agg.startPriceCapabilityDerivation();
        agg.stopPriceCapabilityDerivation();
        await agg.loadCapabilityCoverageMark();
        const b = made(makeBroadcaster(hub));
        expect(published(b)).to.equal(990);
        await passes(agg, 6);
        expect(published(b)).to.equal(state.tip);
        expect(opts.saves.length).to.be.greaterThan(0);
        expect(opts.saves.every((h, i) => h > (i === 0 ? 990 : opts.saves[i - 1]))).to.equal(true);
    });

    it('P4: a sample taken mid-pass after the tip advances never drops below the one before it', async function () {
        let mid = null;
        const hooks = {};
        const { agg, hub } = makeAggregator({ onRead: (c, h) => hooks.onRead && hooks.onRead(c, h) });
        const b = made(makeBroadcaster(hub));
        await passes(agg, 6);
        const before = published(b);
        state.tip = 1001;
        hooks.onRead = () => { if (mid === null) mid = published(b); };
        await passes(agg, 1);
        expect(mid).to.be.at.least(before);
        expect(published(b)).to.be.at.least(mid);
    });
}

describe('capability coverage watermark', function () {
    const track = useCoverageFixture();
    describe('the ready-frame advertisement', function () { registerAdvertisementTests(track); });
    describe('evidence, not timing', function () { registerEvidenceTests(track); });
    describe('no forgiveness and no retreat', function () { registerHoldTests(track); });

    it('the unresolved-height warning no longer claims the verdict heals', async function () {
        const logger = require('../../../../src/observability').getLogger();
        const warn = sinon.stub(logger, 'warn');
        const { agg } = makeAggregator({ fail: new Set([state.tip]) });
        await agg.runPriceCapabilityDerivation();
        const text = warn.getCalls().map(c => String(c.args[0])).join('\n');
        expect(text).to.contain('capability coverage watermark');
        expect(text).to.not.contain('until this');
    });
});
