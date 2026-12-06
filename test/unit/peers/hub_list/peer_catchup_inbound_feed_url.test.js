'use strict';

// Copyright © 2025-2026 Dankest, LLC
// SPDX-License-Identifier: AGPL-3.0-or-later

const { expect } = require('chai');
const sinon = require('sinon');
const proxyquire = require('proxyquire');
const EventEmitter = require('events');
const PeerManager = require('../../../../src/peers/manager.js');
const ValidatorIdentity = require('../../../../src/validators/identity.js');
const HubDbPeerCatchup = require('../../../../src/peers/hub_db/peer_catchup.js');
const { HUB_SCHEMA_VERSION } = require('../../../../src/hub_schema_version.js');

const LOCAL_ADDR = 'ws://local.example:10002';
const REMOTE_ADDR = 'https://remote.example:10002';
const CREATED_AT = '2026-01-02 03:04:05';

function hub(addr) {
    const manager = new PeerManager({ P2P_VALIDATOR_ADDR: addr, REQUIRE_SIGNATURES: true }, null);
    const identity = new ValidatorIdentity(ValidatorIdentity.generate().privkeyHex);
    manager.setIdentity(identity);
    return { manager, identity, pubkey: identity.getPubkeyHex().toLowerCase() };
}

function connectInbound(source, destination) {
    const ws = { _peerAddr: null, _remoteIp: '127.0.0.2', close: sinon.stub() };
    const envelope = source.manager.buildEnvelope('HEARTBEAT', source.manager.heartbeatData('test'));
    destination.manager.handleInbound(ws, JSON.stringify(envelope), null);
    return ws;
}

function skippedRow() {
    return {
        round_number: 17, coin_pair: 'BTC/USD', price: null, reference_block: 800000,
        reference_chain: 'BTC', block_timestamp: 1700000017, validator_count: 0,
        consensus_round: 1, consensus_proof: '[]', status: 'skipped', created_at: CREATED_AT,
        admit_block_btc: null, admit_block_ltc: null, admit_block_doge: null
    };
}

function finalizedRow() {
    return Object.assign(skippedRow(), {
        id: 91, price: '50000', reference_block: 800017, validator_count: 3,
        consensus_proof: '[{"pubkey":"validator","sig":"proof"}]', status: 'finalized'
    });
}

function upgradingDb() {
    let stored = skippedRow();
    return {
        findPriceSnapshotsForRound: sinon.stub().callsFake(async () => [{ ...stored }]),
        setFinalizedPriceSnapshotRound: sinon.stub().callsFake(async (
            round, prices, referenceBlock, blockTimestamp, validatorCount, proof
        ) => {
            stored = Object.assign({}, stored, {
                round_number: round, coin_pair: prices[0].coinPair, price: prices[0].price,
                reference_block: referenceBlock, block_timestamp: blockTimestamp,
                validator_count: validatorCount, consensus_proof: proof, status: 'finalized'
            });
        }),
        stored: () => ({ ...stored })
    };
}

async function testInboundFeedUpgrade() {
    const local = hub(LOCAL_ADDR);
    const remote = hub(REMOTE_ADDR);
    const signerSet = new Set([local.pubkey, remote.pubkey]);
    local.manager.setValidatorPubkeys(new Map());
    remote.manager.setValidatorPubkeys(new Map());
    local.manager.setEffectiveSignerSet(signerSet);
    remote.manager.setEffectiveSignerSet(signerSet);
    connectInbound(remote, local);
    connectInbound(local, remote);

    expect(local.manager.peers.get(REMOTE_ADDR)).to.include({ inbound: true, validatorAddr: REMOTE_ADDR });
    expect(remote.manager.peers.get(LOCAL_ADDR)).to.include({ inbound: true, validatorAddr: LOCAL_ADDR });
    expect(HubDbPeerCatchup.connectedSignerPeers(local.manager)).to.deep.equal([
        { addr: REMOTE_ADDR, identity: REMOTE_ADDR, feedUrl: REMOTE_ADDR, trustedFeedUrl: false }
    ]);
    expect(HubDbPeerCatchup.connectedSignerPeers(remote.manager)).to.deep.equal([
        { addr: LOCAL_ADDR, identity: LOCAL_ADDR, feedUrl: LOCAL_ADDR, trustedFeedUrl: false }
    ]);
    expect(HubDbPeerCatchup.peerFeedUrl(REMOTE_ADDR, 'price_snapshots', 0, 10).href)
        .to.equal('https://remote.example:10002/hub-db/snapshot/price_snapshots?since_id=0&limit=10');

    const db = upgradingDb();
    const verifier = sinon.stub().resolves({ ok: true });
    const fetchPage = sinon.stub().resolves({
        table: 'price_snapshots', schema_version: HUB_SCHEMA_VERSION, rows: [finalizedRow()]
    });
    const catchup = new HubDbPeerCatchup({
        db, peerManager: local.manager, tables: ['price_snapshots'],
        getVerifier: () => verifier, fetchPage, pageSize: 10,
        logger: { warn: sinon.stub(), error: sinon.stub() }
    });

    await catchup.run();

    expect(fetchPage.calledOnceWithExactly(REMOTE_ADDR, 'price_snapshots', 0, 10)).to.equal(true);
    expect(verifier.calledOnce).to.equal(true);
    expect(db.setFinalizedPriceSnapshotRound.calledOnce).to.equal(true);
    expect(db.stored()).to.include({ status: 'finalized', price: '50000', created_at: CREATED_AT });
}

async function testVerifiedConnectSchedulesCatchup() {
    const local = hub(LOCAL_ADDR);
    const remote = hub(REMOTE_ADDR);
    local.manager.setValidatorPubkeys(new Map());
    local.manager.setEffectiveSignerSet(new Set([remote.pubkey]));
    const fetchPage = sinon.stub().resolves({
        table: 'price_snapshots', schema_version: HUB_SCHEMA_VERSION, rows: []
    });
    const catchup = new HubDbPeerCatchup({
        db: {}, peerManager: local.manager, tables: ['price_snapshots'],
        getVerifier: () => async () => true, fetchPage,
        hasRow: async () => false, storeRow: async () => {},
        logger: { warn: sinon.stub(), error: sinon.stub() }
    });
    await catchup.start();

    connectInbound(remote, local);
    await catchup.runningPromise;
    catchup.stop();

    expect(fetchPage.calledOnceWithExactly(REMOTE_ADDR, 'price_snapshots', 0, 10000)).to.equal(true);
}

async function testUnsupportedAnnouncementWarning() {
    const local = hub(LOCAL_ADDR);
    const remote = hub('ftp://remote.example:10002');
    local.manager.setValidatorPubkeys(new Map());
    local.manager.setEffectiveSignerSet(new Set([remote.pubkey]));
    connectInbound(remote, local);
    const logger = { warn: sinon.stub(), error: sinon.stub() };
    const fetchPage = sinon.stub();
    const catchup = new HubDbPeerCatchup({
        db: {}, peerManager: local.manager, tables: ['price_snapshots'],
        getVerifier: () => async () => true, fetchPage, logger
    });

    await catchup.run();

    expect(fetchPage.called).to.equal(false);
    expect(logger.warn.calledOnceWithExactly(
        'Hub DB peer catch-up: connected signer-set peer ftp://remote.example:10002 ' +
        'has no fetchable feed URL; skipping')).to.equal(true);
}

function successfulTransport(capture) {
    return {
        request(url, options, callback) {
            capture.options = options;
            const req = new EventEmitter();
            req.setTimeout = () => {};
            req.destroy = error => req.emit('error', error);
            req.end = () => {
                const res = new EventEmitter();
                res.statusCode = 200;
                res.headers = {};
                callback(res);
                res.emit('data', Buffer.from('{"ok":true}'));
                res.emit('end');
            };
            return req;
        }
    };
}

function catchupClassWithRequest(requestJson) {
    const feedHttp = require('../../../../src/peers/hub_db/peer_feed_http.js');
    const requestPolicy = proxyquire('../../../../src/peers/hub_db/peer_catchup/request_policy.js', {
        '../peer_feed_http.js': { ...feedHttp, requestJson }
    });
    return proxyquire('../../../../src/peers/hub_db/peer_catchup.js', {
        './peer_catchup/request_policy.js': requestPolicy
    });
}

async function runProductionRequestPolicy(network, recordedFeedUrl) {
    const announcedUrl = 'http://10.0.0.7:8332';
    const local = hub(LOCAL_ADDR);
    const remote = hub(announcedUrl);
    local.manager.setValidatorPubkeys(new Map());
    local.manager.setEffectiveSignerSet(new Set([remote.pubkey]));
    connectInbound(remote, local);
    if (recordedFeedUrl) local.manager.validatorFeedUrls.set(announcedUrl, recordedFeedUrl);
    const requestJson = sinon.stub().resolves({
        table: 'price_snapshots', schema_version: HUB_SCHEMA_VERSION, rows: []
    });
    const PolicyCatchup = catchupClassWithRequest(requestJson);
    const catchup = new PolicyCatchup({
        db: {}, peerManager: local.manager, network, feedKey: 'feed-secret',
        tables: ['price_snapshots'], getVerifier: () => async () => true,
        hasRow: async () => false, storeRow: async () => {},
        logger: { warn: sinon.stub(), error: sinon.stub() }
    });
    await catchup.run();
    expect(requestJson.calledOnce).to.equal(true);
    return requestJson.firstCall.args;
}

function registerInboundFeedUrlTests() {
    afterEach(function () { sinon.restore(); });
    it('derives the feed from the verified announced address and upgrades a skipped row', testInboundFeedUpgrade);
    it('schedules catch-up only after the first inbound envelope proves the signer', testVerifiedConnectSchedulesCatchup);
    it('keeps the existing warning when an inbound signer announces a non-dialable protocol',
        testUnsupportedAnnouncementWarning);
}

function registerFeedHttpPolicyTests() {
    afterEach(function () { sinon.restore(); });
    it('blocks a private announced destination before opening a request', async function () {
        const request = sinon.stub();
        const feedHttp = proxyquire('../../../../src/peers/hub_db/peer_feed_http.js', {
            http: { request },
            '../../providers/http_get.js': {
                resolvePinnedAddress: sinon.stub().rejects(new Error('resolves to non-public address')),
                pinnedLookup: sinon.stub(),
            }
        });
        let error;
        try {
            await feedHttp.requestJson(new URL('http://10.0.0.7:8332'), 'secret', 1000, {
                guardDestination: true, sendKey: false
            });
        } catch (caught) { error = caught; }
        expect(error && error.code).to.equal('CATCHUP_DESTINATION_BLOCKED');
        expect(request.called).to.equal(false);
    });
    it('pins a public announced destination and sends it no feed key', async function () {
        const capture = {};
        const pinnedLookup = sinon.stub().returns('pinned-lookup');
        const feedHttp = proxyquire('../../../../src/peers/hub_db/peer_feed_http.js', {
            http: successfulTransport(capture),
            '../../providers/http_get.js': {
                resolvePinnedAddress: sinon.stub().resolves({ address: '203.0.113.7', family: 4 }),
                pinnedLookup,
            }
        });
        await feedHttp.requestJson(new URL('http://peer.example'), 'secret', 1000, {
            guardDestination: true, sendKey: false
        });
        expect(capture.options.headers).to.deep.equal({});
        expect(capture.options.lookup).to.equal('pinned-lookup');
        expect(pinnedLookup.calledOnce).to.equal(true);
    });
    it('keeps the feed key on an operator-recorded destination', async function () {
        const capture = {};
        const resolvePinnedAddress = sinon.stub();
        const feedHttp = proxyquire('../../../../src/peers/hub_db/peer_feed_http.js', {
            http: successfulTransport(capture),
            '../../providers/http_get.js': { resolvePinnedAddress, pinnedLookup: sinon.stub() }
        });
        await feedHttp.requestJson(new URL('http://127.0.0.1'), 'secret', 1000, {
            guardDestination: false, sendKey: true
        });
        expect(capture.options.headers).to.deep.equal({ 'x-api-key': 'secret' });
        expect(capture.options).to.not.have.property('lookup');
        expect(resolvePinnedAddress.called).to.equal(false);
    });
}

function registerProductionRequestPolicyTests() {
    afterEach(function () { sinon.restore(); });
    for (const network of ['mainnet', 'testnet', '']) {
        it('guards an announced destination without a key on ' + (network || 'an empty network'), async function () {
            const args = await runProductionRequestPolicy(network);
            expect(args[0].hostname).to.equal('10.0.0.7');
            expect(args[1]).to.equal('');
            expect(args[3]).to.deep.equal({ guardDestination: true, sendKey: false });
        });
    }
    it('keeps the regtest hatch keyless through the production policy', async function () {
        const args = await runProductionRequestPolicy('regtest');
        expect(args[1]).to.equal('');
        expect(args[3]).to.deep.equal({ guardDestination: false, sendKey: false });
    });
    it('trusts an operator-recorded feed through the production policy', async function () {
        const args = await runProductionRequestPolicy('mainnet', 'http://127.0.0.1:8332');
        expect(args[0].hostname).to.equal('127.0.0.1');
        expect(args[1]).to.equal('feed-secret');
        expect(args[3]).to.deep.equal({ guardDestination: false, sendKey: true });
    });
}

describe('hub DB peer catch-up from inbound-only peers', registerInboundFeedUrlTests);
describe('hub DB peer catch-up HTTP request policy', registerFeedHttpPolicyTests);
describe('hub DB peer catch-up production request policy', registerProductionRequestPolicyTests);
