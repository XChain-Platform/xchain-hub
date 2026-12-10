'use strict';

// Copyright (c) 2025-2026 Dankest, LLC
// SPDX-License-Identifier: AGPL-3.0-or-later

const sinon = require('sinon');
const { expect } = require('chai');
const ReorgHandler = require('../../../../src/anchor/reorg_handler');
const {
    REORG_ALERT,
    XCHAIN_REORG_PREPARE,
    XCHAIN_REORG_COMMIT
} = require('../../../../src/anchor/reorg_handler/message_types.js');
const { createMockHub } = require('../../../helpers/mockHub');
const { VALIDATORS_4 } = require('../../../helpers/fixtures');

const SNAPSHOT_HEIGHT = 1000000;
const REORG_HEIGHT = 500;
const OLD_HASH = 'a'.repeat(64);
const NEW_HASH = 'b'.repeat(64);
const OUTSIDER = {
    addr: 'observer',
    pubkey: 'f'.repeat(64)
};
const handlers = [];

function makeSnapshotHandler(self, members) {
    const registryValidators = members.concat(
        members.some(member => member.pubkey === self.pubkey) ? [] : [self]
    );
    const registry = new Map(registryValidators.map(validator =>
        [validator.addr, validator.pubkey]));
    const hub = createMockHub({
        network: 'regtest',
        validatorAddr: self.addr,
        validatorPubkeys: registry,
        identity: { getPubkeyHex: sinon.stub().returns(self.pubkey) }
    });
    hub.resolveBtcLatestBlock.resolves(SNAPSHOT_HEIGHT);
    hub.capabilitySnapshot = {
        getActiveValidatorSnapshot: sinon.stub().resolves({
            capability: '*',
            blockIndex: SNAPSHOT_HEIGHT,
            count: members.length,
            validators: members.map(member => ({ pubkey: member.pubkey }))
        })
    };
    hub._peerManager.effectiveSignerSet = new Set(members.map(member => member.pubkey));
    const handler = new ReorgHandler(hub);
    handler.setValidatorSet(members);
    sinon.stub(handler, 'verifyReorgAgainstOwnNode').resolves(true);
    sinon.stub(handler, 'executeRollback').resolves();
    handlers.push(handler);
    return { hub, handler };
}

function envelope(sender, type, data) {
    return {
        type,
        sender: sender.addr,
        sig_pubkey: sender.pubkey,
        data: Object.assign({}, data)
    };
}

function registerSnapshotAdmissionTests() {
    it('refuses an empty snapshot without rolling back or broadcasting', async function () {
        const { hub, handler } = makeSnapshotHandler(OUTSIDER, []);
        const timestamp = Date.now();

        let error;
        try {
            await handler.reportReorg('BTC', REORG_HEIGHT, timestamp, OLD_HASH, NEW_HASH);
        } catch (err) {
            error = err;
        }

        expect(error).to.be.an('error').with.property('message')
            .that.includes('deterministic stamped federation snapshot');
        expect(handler.executeRollback.called).to.equal(false);
        expect(handler.pendingReorgs.size).to.equal(0);
        expect(hub._peerManager.broadcast.called).to.equal(false);
    });

    it('keeps a local non-member report passive', async function () {
        const { hub, handler } = makeSnapshotHandler(OUTSIDER, VALIDATORS_4);
        const timestamp = Date.now();

        await handler.reportReorg('BTC', REORG_HEIGHT, timestamp, OLD_HASH, NEW_HASH);

        expect(handler.pendingReorgs.size).to.equal(0);
        expect(handler.executeRollback.called).to.equal(false);
        expect(hub._peerManager.broadcast.called).to.equal(false);
    });
}

function sendRejectedCommits(observer, commit, timestamp) {
    observer.handler.handleCommit(envelope(OUTSIDER, XCHAIN_REORG_COMMIT, commit));
    for (const member of VALIDATORS_4.slice(0, 2)) {
        observer.handler.handleCommit(envelope(member, XCHAIN_REORG_COMMIT, commit));
    }
    observer.handler.handleCommit(Object.assign(
        envelope(VALIDATORS_4[0], XCHAIN_REORG_COMMIT, commit),
        { sender: VALIDATORS_4[2].addr }
    ));
    observer.handler.handleCommit(envelope(
        { addr: VALIDATORS_4[2].addr, pubkey: '7'.repeat(64) },
        XCHAIN_REORG_COMMIT, commit
    ));
    observer.handler.handleCommit(envelope(VALIDATORS_4[2], XCHAIN_REORG_COMMIT,
        Object.assign({}, commit, { btcBlockHeight: SNAPSHOT_HEIGHT - 1 })));
    observer.handler.handleCommit(envelope(VALIDATORS_4[2], XCHAIN_REORG_COMMIT,
        Object.assign({}, commit, { digest: 'c'.repeat(64) })));
    observer.handler.handleCommit(envelope(VALIDATORS_4[2], XCHAIN_REORG_COMMIT,
        Object.assign({}, commit, { reorgId: `BTC:${REORG_HEIGHT - 1}:${timestamp}` })));
    observer.handler.handleCommit(envelope(VALIDATORS_4[2], XCHAIN_REORG_COMMIT,
        Object.assign({}, commit, { btcBlockHeight: undefined })));
    observer.handler.handleCommit(envelope(VALIDATORS_4[2], XCHAIN_REORG_COMMIT,
        Object.assign({}, commit, { digest: undefined })));
    observer.handler.handleCommit(envelope(VALIDATORS_4[2], XCHAIN_REORG_COMMIT,
        Object.assign({}, commit, { reorgId: undefined })));
    observer.handler.handleCommit({
        sender: VALIDATORS_4[2].addr,
        data: Object.assign({}, commit)
    });
}

function registerObserverCommitTests() {
    it('observes a member-opened round and finalizes only from member commits', async function () {
        const observer = makeSnapshotHandler(OUTSIDER, VALIDATORS_4);
        const leader = makeSnapshotHandler(VALIDATORS_4[0], VALIDATORS_4);
        const timestamp = Date.now();
        const reorgId = `BTC:${REORG_HEIGHT}:${timestamp}`;

        await leader.handler.reportReorg('BTC', REORG_HEIGHT, timestamp, OLD_HASH, NEW_HASH);
        const alert = leader.hub._peerManager.broadcast.firstCall.args[1];
        await observer.handler.handleAlert(envelope(VALIDATORS_4[0], REORG_ALERT, alert));

        const pending = observer.handler.pendingReorgs.get(reorgId);
        expect(pending.observer).to.equal(true);
        expect(pending.quorum).to.equal(3);
        expect(pending.preparePubkeys.size).to.equal(0);
        expect(observer.hub._peerManager.broadcast.called).to.equal(false);

        const commit = {
            reorgId: reorgId,
            digest: pending.digest,
            btcBlockHeight: SNAPSHOT_HEIGHT
        };
        sendRejectedCommits(observer, commit, timestamp);

        expect(observer.handler.executeRollback.called).to.equal(false);
        expect(pending.commitPubkeys.size).to.equal(2);

        observer.handler.handleCommit(envelope(VALIDATORS_4[2], XCHAIN_REORG_COMMIT, commit));
        observer.handler.handleCommit(envelope(VALIDATORS_4[3], XCHAIN_REORG_COMMIT, commit));
        expect(observer.handler.executeRollback.calledOnce).to.equal(true);
        expect(observer.handler.executeRollback.firstCall.args[4]).to.equal(3);
        expect(JSON.parse(observer.handler.executeRollback.firstCall.args[5]))
            .to.deep.equal(VALIDATORS_4.slice(0, 3).map(member => member.pubkey));
        expect(observer.hub._peerManager.broadcast.called).to.equal(false);
    });
}

function registerSingleMemberTests() {
    it('requires the sole member commit for a one-member snapshot', async function () {
        const members = VALIDATORS_4.slice(0, 1);
        const observer = makeSnapshotHandler(OUTSIDER, members);
        const timestamp = Date.now();
        const reorgId = `BTC:${REORG_HEIGHT}:${timestamp}`;
        const alert = {
            chain: 'BTC',
            reorgHeight: REORG_HEIGHT,
            timestamp: timestamp,
            reorgId: reorgId,
            oldHash: OLD_HASH,
            newHash: NEW_HASH,
            btcBlockHeight: SNAPSHOT_HEIGHT
        };

        await observer.handler.handleAlert(envelope(members[0], REORG_ALERT, alert));

        const pending = observer.handler.pendingReorgs.get(reorgId);
        expect(pending.quorum).to.equal(1);
        expect(observer.handler.executeRollback.called).to.equal(false);

        observer.handler.handleCommit(envelope(members[0], XCHAIN_REORG_COMMIT, {
            reorgId: reorgId,
            digest: pending.digest,
            btcBlockHeight: SNAPSHOT_HEIGHT
        }));

        expect(observer.handler.executeRollback.calledOnce).to.equal(true);
        expect(observer.handler.executeRollback.firstCall.args[4]).to.equal(1);
        expect(observer.hub._peerManager.broadcast.called).to.equal(false);
    });
}

function registerSenderValidationTests() {
    it('makes members drop non-member alerts even when the sender names a member address', async function () {
        const leader = makeSnapshotHandler(VALIDATORS_4[0], VALIDATORS_4);
        const target = makeSnapshotHandler(VALIDATORS_4[1], VALIDATORS_4);
        const timestamp = Date.now();
        const reorgId = `BTC:${REORG_HEIGHT}:${timestamp}`;

        target.hub._peerManager.validatorPubkeys.set(OUTSIDER.addr, OUTSIDER.pubkey);
        await leader.handler.reportReorg('BTC', REORG_HEIGHT, timestamp, OLD_HASH, NEW_HASH);
        const alert = leader.hub._peerManager.broadcast.firstCall.args[1];

        await target.handler.handleAlert(envelope(OUTSIDER, REORG_ALERT, alert));
        await target.handler.handleAlert(Object.assign(
            envelope(OUTSIDER, REORG_ALERT, alert),
            { sender: VALIDATORS_4[0].addr }
        ));

        expect(target.handler.pendingReorgs.has(reorgId)).to.equal(false);
        expect(target.hub._peerManager.broadcast.called).to.equal(false);
    });
}

function registerMemberPathTests() {
    it('keeps a snapshot member on the existing prepare and commit path', async function () {
        const { hub, handler } = makeSnapshotHandler(VALIDATORS_4[0], VALIDATORS_4);
        const timestamp = Date.now();
        const reorgId = `BTC:${REORG_HEIGHT}:${timestamp}`;

        await handler.reportReorg('BTC', REORG_HEIGHT, timestamp, OLD_HASH, NEW_HASH);

        const pending = handler.pendingReorgs.get(reorgId);
        expect(pending.observer).to.equal(false);
        expect(pending.preparePubkeys.has(VALIDATORS_4[0].pubkey)).to.equal(true);
        expect(hub._peerManager.broadcast.getCalls().map(call => call.args[0]))
            .to.deep.equal([REORG_ALERT, XCHAIN_REORG_PREPARE]);

        const prepare = Object.assign({}, hub._peerManager.broadcast.secondCall.args[1]);
        await handler.handlePrepare(envelope(VALIDATORS_4[1], XCHAIN_REORG_PREPARE, prepare));
        await handler.handlePrepare(envelope(VALIDATORS_4[2], XCHAIN_REORG_PREPARE, prepare));

        expect(pending._commitSent).to.equal(true);
        expect(pending.commitPubkeys.has(VALIDATORS_4[0].pubkey)).to.equal(true);
        expect(hub._peerManager.broadcast.getCalls().map(call => call.args[0]))
            .to.deep.equal([REORG_ALERT, XCHAIN_REORG_PREPARE, XCHAIN_REORG_COMMIT]);
        expect(handler.executeRollback.called).to.equal(false);
    });
}

describe('reorg snapshot observer', function () {
    afterEach(function () {
        for (const handler of handlers) {
            for (const pending of handler.pendingReorgs.values()) {
                if (pending.timer) clearTimeout(pending.timer);
            }
        }
        handlers.length = 0;
        sinon.restore();
    });

    registerSnapshotAdmissionTests();
    registerObserverCommitTests();
    registerSingleMemberTests();
    registerSenderValidationTests();
    registerMemberPathTests();
});
