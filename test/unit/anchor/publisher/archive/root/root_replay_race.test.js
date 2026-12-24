'use strict';

const { EventEmitter } = require('events');
const { expect } = require('chai');
const sinon = require('sinon');
const StateAnchorPublisher = require('../../../../../../src/anchor/publisher.js');
const backfillIdentity = require('../../../../../../src/anchor/publisher/archive/backfill_identity.js');
const checkpointDb = require('../../../../../../src/db/state_checkpoints.js');
const anchorDb = require('../../../../../../src/db/anchor.js');
const finalized = require('../../../../../../src/anchor/publisher/archive/finalized.js');

const TX1 = '1'.repeat(64);
const TX2 = '2'.repeat(64);

describe('row-root reconnect replay race', function () {
    it('rebuilds the replay wrapper with the same BTC-first then chain order as the round', async function () {
        let sql = '';
        const db = { doQuery: async statement => { sql = statement; return []; } };
        await checkpointDb.findAnchorWrapperCheckpointByTxid.call(db, 'regtest', TX1);
        expect(sql).to.include("CASE WHEN chain = 'BTC' THEN 0 ELSE 1 END, chain ASC");
        expect(sql).not.to.include('checkpoint_seq DESC');
    });

    it('replays only roots above the peer floor with one wrapper read at attach', async function () {
        const sent = [];
        let replayArgs;
        let wrapperReads = 0;
        const peers = new EventEmitter();
        peers.peers = new Map([['open-peer', { state: 'open', validatorAddr: 'validator-peer' }]]);
        peers.sendToPeer = (peer, type, data) => { sent.push({ peer, type, data }); return true; };
        peers.peerSettledRootSeq = () => 18;
        const pub = Object.create(StateAnchorPublisher.prototype);
        Object.assign(pub, {
            network: 'regtest',
            peerManager: peers,
            identity: { getPubkeyHex: () => 'a'.repeat(64), sign: () => 'b'.repeat(128) },
            db: {
                findLatestOwnAnchorBundleSections: async () => [
                    { chain: 'BTC', network: 'regtest', block_index: 10,
                        checkpoint_seq: 2, snapshot_block: 10, txid: TX2 }
                ],
                findAnchorRootBatchesAnchoredByAuthorAfter: async (...args) => {
                    replayArgs = args;
                    return [
                    { network: 'regtest', batch_seq: 19, row_root: 'd'.repeat(64),
                        row_count: 1, match_count: 1, anchor_txid: TX2 }
                    ];
                },
                findAnchorWrapperCheckpointsByTxids: async (network, txids) => {
                    wrapperReads++;
                    expect(network).to.equal('regtest');
                    expect(txids).to.deep.equal([TX2]);
                    return [{ anchor_txid: TX2, chain: 'BTC', network: 'regtest',
                        block_index: 10, checkpoint_seq: 2, snapshot_block: 10 }];
                }
            },
            handleMessage() {}
        });
        pub.listenToPeers();
        await new Promise(resolve => setImmediate(resolve));
        expect(sent.map(frame => frame.type)).to.deep.equal([
            'XANC_BUNDLE_DONE', 'XANC_FINALIZED'
        ]);
        expect(sent.filter(frame => frame.type === 'XANC_FINALIZED')
            .map(frame => frame.data.batch_seq)).to.deep.equal([19]);
        expect(replayArgs).to.deep.equal(['regtest', 'a'.repeat(64), 18, 32]);
        expect(wrapperReads).to.equal(1);
        pub.stopListeningToPeers();
    });
});

describe('row-root reconnect replay race', function () {
    it('chooses BTC from index-ordered wrapper sections', async function () {
        const sent = [];
        const pub = Object.create(StateAnchorPublisher.prototype);
        Object.assign(pub, {
            network: 'regtest',
            peerManager: {
                peerSettledRootSeq: () => 17,
                sendToPeer: (_peer, type, data) => sent.push({ type, data })
            },
            identity: { getPubkeyHex: () => 'a'.repeat(64), sign: () => 'b'.repeat(128) },
            db: {
                findAnchorRootBatchesAnchoredByAuthorAfter: async () => [{
                    network: 'regtest', batch_seq: 18, row_root: 'd'.repeat(64),
                    row_count: 1, match_count: 0, anchor_txid: TX1
                }],
                findAnchorWrapperCheckpointsByTxids: async () => [
                    { anchor_txid: TX1, chain: 'DOGE', network: 'regtest',
                        block_index: 11, checkpoint_seq: 2, snapshot_block: 11 },
                    { anchor_txid: TX1, chain: 'BTC', network: 'regtest',
                        block_index: 10, checkpoint_seq: 2, snapshot_block: 10 }
                ]
            }
        });
        await pub.reannounceLatestOwnAnchor('peer');
        expect(sent[0].type).to.equal('XANC_FINALIZED');
        expect(sent[0].data.checkpoint.chain).to.equal('BTC');
    });

    it('rebuilds the latest own bundle without multiplying marker and checkpoint sections', async function () {
        let sql = '';
        await anchorDb.findLatestOwnAnchorBundleSections.call({
            doQuery: async statement => { sql = statement; return []; }
        }, 'regtest');
        expect(sql).to.include('FROM state_checkpoints sc FORCE INDEX (idx_sc_network_anchor)');
        expect(sql).to.include('sc.anchor_txid = (SELECT');
        expect(sql).not.to.include('JOIN state_checkpoints');
    });
});

describe('row-root reconnect replay race', function () {
    it('forces form-2 settlement through the exact root verifier even if a v1 wrapper verifies', async function () {
        const rootVerifier = sinon.stub().resolves('rejected:root-content');
        const legacyVerifier = sinon.stub().resolves('verified');
        const ctx = Object.assign({
            observedRootArchiveKey: () => ({ row_root: 'c'.repeat(64) }),
            verifyRootArchiveOnChain: rootVerifier,
            observedBackfillArchiveKey: () => ({ cp: {} }),
            observedV1ArchiveKey: () => ({ cp: {} }),
            verifyFinalizedArchiveAgainstKey: legacyVerifier
        }, backfillIdentity);
        expect(await ctx.verifyFinalizedArchiveBackfill({ form: 2, batch_seq: 18 }, 'author'))
            .to.equal('rejected:root-content');
        expect(rootVerifier.calledOnce).to.equal(true);
        expect(legacyVerifier.called).to.equal(false);
    });

    it('admits replay from metadata and reads the held body once only after settlement', async function () {
        const bodyJson = JSON.stringify({ v: 1, network: 'regtest', batch_seq: 18,
            matches: [{ match_id: 'm1' }] });
        const metadata = sinon.stub().resolves([{
            status: 'signed', author: 'a'.repeat(64), batch_seq: 18,
            row_count: 1, match_count: 1
        }]);
        const getBatch = sinon.stub().resolves([{
            status: 'signed', author: 'a'.repeat(64), batch_seq: 18,
            row_count: 1, match_count: 1, body_json: bodyJson }]);
        const settle = sinon.stub().resolves();
        const ctx = Object.assign({
            db: { getAnchorRootBatchMetadata: metadata, getAnchorRootBatch: getBatch },
            settleRootArchiveBody: settle,
            _observedArchiveLeadersCap: 32, recordObservedArchiveLeader() {}
        }, require('../../../../../../src/anchor/publisher/archive/root/root_observed.js'));
        ctx.verifyRootArchiveOnChain = async () => 'verified';
        const data = {
            batch_seq: 18, network: 'regtest', row_root: 'c'.repeat(64),
            row_count: 1, match_count: 1, txid: TX1,
            snapshot_block: 9,
            checkpoint: { chain: 'BTC', network: 'regtest', block_index: 9,
                checkpoint_seq: 1, snapshot_block: 9 }
        };
        await ctx.recoverObservedRootArchiveKey(data, 'a'.repeat(64));
        expect(await ctx.settleObservedRootArchive(data, 'a'.repeat(64))).to.equal(true);
        expect(metadata.callCount).to.equal(1);
        expect(getBatch.callCount).to.equal(1);
        expect(settle.calledOnceWithMatch(sinon.match({ rowRoot: 'c'.repeat(64) }), bodyJson)).to.equal(true);
    });
});

describe('row-root reconnect replay race', function () {
    it('deduplicates and serializes a burst of replayed finalizations', async function () {
        let active = 0, maxActive = 0;
        const gates = [];
        const ctx = Object.assign({ announceQueueMax: 8, announceRetryMs: 1000 }, finalized);
        ctx.handleFinalized = sinon.stub().callsFake(async () => {
            active++;
            maxActive = Math.max(maxActive, active);
            await new Promise(resolve => gates.push(resolve));
            active--;
        });
        const frame = seq => ({ data: { sig_pubkey: 'a'.repeat(64), batch_seq: seq,
            row_root: String(seq).padStart(64, '0'), txid: TX1, sig: 's' + seq } });
        const pass = ctx.enqueueFinalized(frame(18));
        ctx.enqueueFinalized(frame(18));
        ctx.enqueueFinalized(frame(19));
        await new Promise(resolve => setImmediate(resolve));
        expect(ctx.handleFinalized.callCount).to.equal(1);
        gates.shift()();
        await new Promise(resolve => setImmediate(resolve));
        expect(ctx.handleFinalized.callCount).to.equal(2);
        gates.shift()();
        await pass;
        expect(maxActive).to.equal(1);
    });
});
