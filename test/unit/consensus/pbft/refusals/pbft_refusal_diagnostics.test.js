'use strict';

const sinon = require('sinon');
const { expect } = require('chai');
const Consensus = require('../../../../../src/consensus/pbft.js');
const diagnostics = require('../../../../../src/consensus/diagnostics.js');
const observability = require('../../../../../src/observability');
const { createMockHub } = require('../../../../helpers/mockHub.js');
const { VALIDATORS_4 } = require('../../../../helpers/fixtures.js');

let hub, consensus, peers, lines;

function counterValue(reason, phase) {
    const prefix = `xchain_pbft_drops_total{reason="${reason}",phase="${phase}"}`;
    const line = observability.getRegistry().render().split('\n')
        .find(value => value.startsWith(prefix));
    return line ? Number(line.trim().split(' ').pop()) : 0;
}

function dropLines(reason) {
    return lines.filter(line => line.includes('PBFT_DROP') &&
        (!reason || line.includes('reason=' + reason)));
}

function envelope(seq, view, sender = VALIDATORS_4[1].addr, digest = 'd'.repeat(64)) {
    return {
        sender,
        sig_pubkey: VALIDATORS_4[1].pubkey,
        data: { seq, view, btcBlockHeight: 0, configDigest: digest }
    };
}

function registerFollowerDropTests() {
    it('records invalid follower config instead of swallowing the refusal', async function () {
        const config = [];
        await consensus.handlePrePrepare({
            sender: VALIDATORS_4[1].addr,
            sig_pubkey: VALIDATORS_4[1].pubkey,
            data: { seq: 1, view: 0, config, configDigest: consensus.digest(config), btcBlockHeight: 0 }
        });

        expect(consensus.pendingProposals.size).to.equal(0);
        expect(peers.broadcast.called).to.equal(false);
        expect(dropLines('config_invalid')).to.have.lengthOf(1);
        expect(dropLines('config_invalid')[0]).to.include('round=1');
        expect(counterValue('config_invalid', 'preprepare')).to.equal(1);
    });

    it('records PREPARE and COMMIT digest mismatches at their real handlers', function () {
        consensus.pendingProposals.set(7, {
            digest: 'a'.repeat(64), prepares: new Set(), commits: new Set(),
            resolved: false, applied: false, quorum: 3
        });

        consensus.handlePrepare(envelope(7, 0, VALIDATORS_4[1].addr, 'b'.repeat(64)));
        consensus.handleCommit(envelope(7, 0, VALIDATORS_4[2].addr, 'c'.repeat(64)));

        expect(counterValue('digest_mismatch', 'prepare')).to.equal(1);
        expect(counterValue('digest_mismatch', 'commit')).to.equal(1);
        expect(dropLines('digest_mismatch')).to.have.lengthOf(2);
    });
}

function registerViewRefusalTest() {
    it('records each certified-view refusal and logs an intentional hold once', function () {
        consensus.holdUncertifiedPrePrepare(envelope(1, 101), new Set());
        consensus.quorumViews.set(2, { seq: 2, view: 2, signer: 'floor' });
        consensus.holdUncertifiedPrePrepare(envelope(2, 1), new Set());
        sinon.stub(consensus, 'leaderIdentityOk').callsFake((seq, view, env) => env.sender !== 'wrong');
        sinon.stub(consensus, 'resolveSenderPubkey').callsFake(env => env.sender === 'no-key' ? null : 'aa');
        consensus.holdUncertifiedPrePrepare(envelope(3, 1, 'wrong'), new Set());
        consensus.holdUncertifiedPrePrepare(envelope(4, 1, 'no-key'), new Set());
        const held = envelope(5, 1, 'leader');
        consensus.holdUncertifiedPrePrepare(held, new Set());
        consensus.holdUncertifiedPrePrepare(held, new Set());

        for (const reason of ['view_out_of_range', 'stale_view', 'wrong_leader',
            'no_signer_key', 'held_uncertified_view']) {
            expect(counterValue(reason, 'preprepare'), reason).to.equal(1);
        }
        expect(dropLines('held_uncertified_view')).to.have.lengthOf(1);
    });
}

function registerAuthoringGuardTest() {
    it('refuses held authoring before opening a timer or pending round', async function () {
        const clock = sinon.useFakeTimers();
        sinon.stub(consensus, 'lockSnapshot').resolves({
            snapshot: null, weighted: false, requestedBlockIndex: 0
        });
        sinon.stub(consensus, 'isFederated').returns(false);
        sinon.stub(consensus, 'getQuorum').returns(3);
        sinon.stub(consensus, 'leaderAt').returns(VALIDATORS_4[0]);
        sinon.stub(consensus, 'getLeader').returns(VALIDATORS_4[0]);
        sinon.stub(consensus, 'isLeaderIdentity').returns(true);
        const viewChange = sinon.spy(consensus, 'initiateViewChange');
        peers.authoringHeld = sinon.stub().returns(true);
        consensus.timeout = 5;

        let error;
        try { await consensus.propose({ setting: true }); } catch (err) { error = err; }
        await clock.tickAsync(10);

        expect(error && error.message).to.include('not in the chain-effective signer set');
        expect(consensus.seq).to.equal(1);
        expect(consensus.pendingProposals.size).to.equal(0);
        expect(peers.broadcast.called).to.equal(false);
        expect(viewChange.called).to.equal(false);
        clock.restore();
    });
}

describe('config PBFT refusal diagnostics', function () {
    beforeEach(function () {
        observability._resetObservability();
        diagnostics.resetDiagnostics();
        lines = [];
        const push = line => lines.push(line);
        observability.installObservability(null, {
            service: 'xchain-hub', env: {}, console: { log: push, warn: push, error: push }
        });
        hub = createMockHub({ network: 'regtest', validatorAddr: VALIDATORS_4[0].addr });
        peers = hub.getPeerManager();
        consensus = new Consensus(hub);
        consensus.setValidatorSet(VALIDATORS_4);
        sinon.stub(consensus, 'isKnownSender').returns(true);
    });

    afterEach(async function () {
        await consensus.stop();
        sinon.restore();
        observability._resetObservability();
        diagnostics.resetDiagnostics();
    });

    registerFollowerDropTests();
    registerViewRefusalTest();
    registerAuthoringGuardTest();
});
