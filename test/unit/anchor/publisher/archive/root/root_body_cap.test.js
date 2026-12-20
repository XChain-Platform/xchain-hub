'use strict';

// Copyright (c) 2025-2026 Dankest, LLC
// SPDX-License-Identifier: AGPL-3.0-or-later

// A root batch body is stored only at or under the builder's byte cap. The leader trims
// every body to ARCHIVE_MAX_JSON_BYTES in UTF-8 bytes before it proposes, so a body past
// that cap can only come from a hostile leader or peer, and no store path keeps one.

const crypto = require('crypto');
const zlib = require('zlib');
const { expect } = require('chai');
const sinon = require('sinon');
const proxyquire = require('proxyquire').noCallThru();
const storeMethods = require('../../../../../../src/anchor/publisher/archive/root/root_store.js');
const { ARCHIVE_MAX_JSON_BYTES } = require('../../../../../../src/anchor/publisher/constants.js');

const AUTHOR = 'a'.repeat(64);
const ROW = { match_id: 'match-1', status: 'finalized' };

function leafRoot(kind, row) {
    const joined = Buffer.from(['XCAROW', '1', kind, JSON.stringify(row)].join('\0'));
    return crypto.createHash('sha256').update(Buffer.concat([Buffer.from([0]), joined])).digest('hex');
}

// A valid one-match body padded to exactly `bytes` UTF-8 bytes with `unit` characters.
function bodyOf(bytes, unit = 'x') {
    const shell = JSON.stringify({ v: 1, network: 'regtest', batch_seq: 7, matches: [ROW], pad: '' });
    const room = bytes - Buffer.byteLength(shell, 'utf8');
    const unitBytes = Buffer.byteLength(unit, 'utf8');
    const pad = unit.repeat(Math.floor(room / unitBytes)) + 'x'.repeat(room % unitBytes);
    const json = JSON.stringify({ v: 1, network: 'regtest', batch_seq: 7, matches: [ROW], pad });
    expect(Buffer.byteLength(json, 'utf8')).to.equal(bytes);
    return json;
}

function details(bodyJson) {
    return { network: 'regtest', rowRoot: leafRoot('matches', ROW), author: AUTHOR,
        batchSeq: 7, rowCount: 1, matchCount: 1, bodyJson };
}

function store() {
    return Object.assign({
        db: { createAnchorRootBatch: sinon.stub().resolves({ anchored: false }),
            getAnchorRootBatch: sinon.stub().resolves([]) },
        peerManager: { broadcast: sinon.stub(), sendToPeer: sinon.stub().returns(true) },
    }, storeMethods);
}

async function refusal(work) {
    try { await work(); } catch (error) { return error; }
    return null;
}

function follower() {
    const sent = [], stored = [], observed = [], claims = [];
    const methods = proxyquire('../../../../../../src/anchor/publisher/archive/root/root_sign.js', {
        './row_root.js': {
            publisherRowRootGateReady: async () => true,
            archiveRootCommitment: () => ({ rowCount: 1, matchCount: 1, rowRoot: 'a'.repeat(64) })
        },
        '../../canonical_forms.js': { rootArchiveCanonical: () => 'root-canonical' },
        '../../../../validators/identity.js': { verify: () => true }
    });
    const publisher = Object.assign({
        network: 'regtest',
        identity: { getPubkeyHex: () => '1'.repeat(64), sign: () => 'signed' },
        archiveFollowerPubkeys: async () => ['1'.repeat(64), '2'.repeat(64)],
        db: { getStateCheckpointByChainAndNetwork: async () => [{}] },
        ownArchiveWrapper: () => ({ snapshot_block: 5, network: 'regtest' }),
        verifyArchiveRows: async () => ({ ok: true, refused: [] }),
        getNextBatchSeq: async () => 7,
        recordObservedArchiveLeader: () => observed.push('leader'),
        recordObservedArchiveContent: () => observed.push('content'),
        recordObservedRootArchiveKey: () => observed.push('root'),
        claimArchiveWrapperSlot: async () => { claims.push(1); return true; },
        storeSignedRootArchive: async value => stored.push(value),
        peerManager: { broadcast: (type, value) => sent.push({ type, value }) }
    }, methods);
    return { publisher, sent, stored, observed, claims };
}

function signRequest(payload) {
    return { data: {
        network: 'regtest', snapshot_block: 5,
        checkpoint: { chain: 'BTC', network: 'regtest', block_index: 5, checkpoint_seq: 1, snapshot_block: 5 },
        batch_seq: 7, row_count: 1, match_count: 1, row_root: 'a'.repeat(64),
        archive_b64: zlib.gzipSync(payload).toString('base64url'),
        sig_pubkey: '2'.repeat(64), sig: 'leader-signature'
    } };
}

function registerStoreCases() {
    describe('store paths', function () {
        for (const method of ['storeProposedRootArchive', 'storeSignedRootArchive', 'storeAnchoredRootArchive']) {
            it(method + ' refuses a body one byte over the cap and stores nothing', async function () {
                const pub = store();
                const error = await refusal(() => pub[method](details(bodyOf(ARCHIVE_MAX_JSON_BYTES + 1))));
                expect(error).to.be.an('error');
                expect(error.message).to.match(/exceeds/);
                expect(pub.db.createAnchorRootBatch.called).to.equal(false);
            });

            it(method + ' stores a body of exactly the cap', async function () {
                const pub = store();
                const bodyJson = bodyOf(ARCHIVE_MAX_JSON_BYTES);
                await pub[method](details(bodyJson));
                expect(pub.db.createAnchorRootBatch.calledOnce).to.equal(true);
                expect(pub.db.createAnchorRootBatch.firstCall.args[0].bodyJson).to.equal(bodyJson);
            });
        }

        it('measures the cap in UTF-8 bytes, not characters', async function () {
            const pub = store();
            const bodyJson = bodyOf(ARCHIVE_MAX_JSON_BYTES + 3, '\u00e9');
            expect(bodyJson.length).to.be.below(ARCHIVE_MAX_JSON_BYTES);
            const error = await refusal(() => pub.storeSignedRootArchive(details(bodyJson)));
            expect(error).to.be.an('error');
            expect(pub.db.createAnchorRootBatch.called).to.equal(false);
        });
    });
}

function registerFetchCases() {
    describe('peer fetch', function () {
        function pending(pub) {
            pub.requestRootArchiveRows({ network: 'regtest', row_root: leafRoot('matches', ROW), author: AUTHOR,
                batch_seq: 7, row_count: 1, match_count: 1, anchor_txid: 'b'.repeat(64), doge_block: 9 });
        }

        it('refuses an XANCROWS body over the cap and keeps the request open', async function () {
            const pub = store();
            pending(pub);
            const ok = await pub.handleRows({ data: { network: 'regtest', row_root: leafRoot('matches', ROW),
                row_count: 1, match_count: 1, body_json: bodyOf(ARCHIVE_MAX_JSON_BYTES + 1) } });
            expect(ok).to.equal(false);
            expect(pub.db.createAnchorRootBatch.called).to.equal(false);
            expect(pub.anchorRootRowRequests.size).to.equal(1);
        });

        it('stores an XANCROWS body of exactly the cap', async function () {
            const pub = store();
            pending(pub);
            const ok = await pub.handleRows({ data: { network: 'regtest', row_root: leafRoot('matches', ROW),
                row_count: 1, match_count: 1, body_json: bodyOf(ARCHIVE_MAX_JSON_BYTES) } });
            expect(ok).to.equal(true);
            expect(pub.db.createAnchorRootBatch.calledOnce).to.equal(true);
        });
    });
}

function registerSignCases() {
    describe('follower sign', function () {
        it('neither signs, claims a slot nor stores a body over the cap', async function () {
            const f = follower();
            await f.publisher.handleRootSignReq(signRequest(bodyOf(ARCHIVE_MAX_JSON_BYTES + 1)));
            expect(f.stored).to.deep.equal([]);
            expect(f.sent).to.deep.equal([]);
            expect(f.claims).to.deep.equal([]);
            expect(f.observed).to.not.include('content');
        });

        it('refuses a payload whose invalid UTF-8 grows past the cap once decoded', async function () {
            const f = follower();
            const raw = Buffer.from(bodyOf(ARCHIVE_MAX_JSON_BYTES - 4), 'utf8');
            const payload = Buffer.concat([raw.subarray(0, raw.length - 2), Buffer.from([0xff, 0xff]), raw.subarray(raw.length - 2)]);
            expect(payload.length).to.be.at.most(ARCHIVE_MAX_JSON_BYTES);
            await f.publisher.handleRootSignReq(signRequest(payload));
            expect(f.stored).to.deep.equal([]);
            expect(f.sent).to.deep.equal([]);
        });

        it('signs and stores a body of exactly the cap', async function () {
            const f = follower();
            const bodyJson = bodyOf(ARCHIVE_MAX_JSON_BYTES);
            await f.publisher.handleRootSignReq(signRequest(bodyJson));
            expect(f.stored).to.have.lengthOf(1);
            expect(f.stored[0].bodyJson).to.equal(bodyJson);
            expect(f.sent).to.have.lengthOf(1);
            expect(f.sent[0].value.sig).to.equal('signed');
        });
    });
}

describe('ANCHOR row root body byte cap', function () {
    this.timeout(120000);
    registerStoreCases();
    registerFetchCases();
    registerSignCases();
});
