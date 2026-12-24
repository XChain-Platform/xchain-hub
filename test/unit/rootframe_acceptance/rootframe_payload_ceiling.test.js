'use strict';

// Copyright © 2025-2026 Dankest, LLC
// SPDX-License-Identifier: AGPL-3.0-or-later

const crypto = require('node:crypto');
const WebSocket = require('ws');
const sinon = require('sinon');
const { expect } = require('chai');
const PeerManager = require('../../../src/peers/manager.js');
const ValidatorIdentity = require('../../../src/validators/identity.js');
const rootObserved = require('../../../src/anchor/publisher/archive/root/root_observed.js');
const rootStore = require('../../../src/anchor/publisher/archive/root/root_store.js');
const publishMethods = require('../../../src/anchor/publisher/archive/publish.js');
const quarantineMethods = require('../../../src/anchor/publisher/archive/quarantine.js');
const { archiveRootCommitment } = require('../../../src/anchor/publisher/archive/root/row_root.js');
const { getLogger } = require('../../../src/observability');

const LIMIT = 65536;
const AUTHOR = '7c0ed53b32fde969a44e03e6538f95994de32c27ecdb69409a287e5e3026ca36';
const ANCHOR_TXID = 'a7da4534a5ffac741a41a200f5d866cea3dc6f950007b3a1b457f6b979144212';

function config() {
    return {
        P2P_VALIDATOR_ADDR: 'ws://upgraded-hub:10001', P2P_PORT: 0, P2P_HOST: '127.0.0.1',
        P2P_MAX_PAYLOAD: LIMIT, P2P_MSG_DEDUP_TTL: 60000,
        P2P_HEARTBEAT_INTERVAL: 15000, SEED_NODES: [], REQUIRE_SIGNATURES: false
    };
}

function priceRows(count) {
    return Array.from({ length: count }, (_, i) => ({
        round_number: 100 + Math.floor(i / 200), coin_pair: 'RR1N' + String(i % 200).padStart(4, '0') + '/USD',
        price: '1.' + String(i).padStart(8, '0'), reference_block: 981282,
        reference_chain: 'BTC', block_timestamp: 1730000000,
        validator_count: 5, consensus_round: 1,
        consensus_proof: JSON.stringify({ batch: { first_round: 100, last_round: 102,
            btc_block_height: 981282 }, sigs: [] }), status: 'finalized',
        source_chain: 'DOGE', source_action_index: i, batch_block_time: 1730000000
    }));
}

function frameBytes(pm, type, data) {
    return Buffer.byteLength(JSON.stringify(pm.buildEnvelope(type, data)), 'utf8');
}

function expectRefusalFrames(pm, identity, sink, errors) {
    const refusedRows = priceRows(505).map(row => ({
        kind: 'price_snapshots', key: row.round_number + ':' + row.coin_pair,
        reason: 'price snapshots fails deterministic verification'
    }));
    const refusal = pm.buildEnvelope('XANC_SIGN', {
        batch_seq: 1, sig_pubkey: identity.getPubkeyHex(), sig: '',
        refused_rows: refusedRows, refusal_sig: 'f'.repeat(128)
    });
    expect(Buffer.byteLength(JSON.stringify(refusal), 'utf8')).to.be.below(LIMIT);
    pm.relay(refusal, { readyState: WebSocket.OPEN });
    expect(errors.getCalls().some(call => String(call.args[0]).includes('refusing oversized outbound frame')))
        .to.equal(false);
    expect(sink.send.callCount).to.equal(1);
    expect(Buffer.byteLength(sink.send.firstCall.args[0], 'utf8')).to.be.at.most(LIMIT);
    sink.send.resetHistory();
    const refusalPublisher = Object.assign({ peerManager: pm, identity }, quarantineMethods);
    const manyRefusals = priceRows(2000).map(row => ({
        kind: 'price_snapshots', key: row.round_number + ':' + row.coin_pair,
        reason: 'price snapshots fails deterministic verification'
    }));
    expect(refusalPublisher.broadcastPagedArchiveRowRefusal(
        'XANC_SIGN', 2, manyRefusals)).to.be.greaterThan(1);
    expect(sink.send.callCount).to.be.greaterThan(1);
    for(const call of sink.send.getCalls())
        expect(Buffer.byteLength(call.args[0], 'utf8')).to.be.at.most(LIMIT);
}

function settlementFixture() {
    const body = { v: 1, network: 'mainnet', batch_seq: 1,
        matches: [], price_snapshots: priceRows(525) };
    const bodyJson = JSON.stringify(body);
    const commitment = archiveRootCommitment(body);
    const held = {
        id: 1, network: 'mainnet', chain: 'BTC', block_index: 981282,
        checkpoint_seq: 981288, row_root: commitment.rowRoot, author: AUTHOR,
        batch_seq: 1, row_count: commitment.rowCount, match_count: 0,
        status: 'signed', body_json: bodyJson, created_at: new Date()
    };
    const ctx = Object.assign({
        network: 'mainnet', dogeConfirmations: 60, announceRetryMs: 1000,
        indexers: { DOGE: { url: 'indexer' } },
        indexerCall: async (_coin, method, params) => {
            expect(method).to.equal('getarchiveanchorbyroot');
            expect(params).to.include({ chain: 'BTC', network: 'mainnet', block_index: 981282,
                checkpoint_seq: 981288, row_root: commitment.rowRoot,
                row_count: 525, match_count: 0 });
            return { exists: true, status: 'valid', version: 3, txid: ANCHOR_TXID,
                row_root: commitment.rowRoot, row_count: 525, match_count: 0,
                match_batch_seq: 1, confirmations: 190, block_index_doge: 6510206 };
        },
        db: { findSignedAnchorRootBatches: async () => held.status === 'signed' ? [held] : [] },
        settleRootArchiveBody: async (expected, received) => {
            expect(received).to.equal(bodyJson);
            expect(expected).to.include({ batchSeq: 1, rowCount: 525, anchorTxid: ANCHOR_TXID });
            held.status = 'anchored';
            held.anchor_txid = expected.anchorTxid;
        },
        noteConsumedBatchSeq: () => {},
        identity: { getPubkeyHex: () => '1'.repeat(64) }, dogeAddress: 'DLocalAddress'
    }, rootObserved);
    return { bodyJson, commitment, held, ctx, settlementFrames: [] };
}

async function collectSettlementFrames(pm, state) {
    const { bodyJson, commitment, held, settlementFrames } = state;
    const finalized = publishMethods.rootFinalizedAnnouncement.call({
        identity: { getPubkeyHex: () => AUTHOR, sign: () => 'a'.repeat(128) },
        finalizedRootCanonical: () => 'canonical'
    }, { cp: { chain: 'BTC', network: 'mainnet', block_index: 981282,
        checkpoint_seq: 981288, snapshot_block: 981288 }, batchSeq: 1,
        rowRoot: commitment.rowRoot, rowCount: 525, matchCount: 0 }, ANCHOR_TXID);
    settlementFrames.push(frameBytes(pm, 'XANC_FINALIZED', finalized));
    const responseCtx = {
        db: { getAnchorRootBatch: async () => [{ ...held, body_json: bodyJson }] },
        peerManager: { config: config(), sendToPeer: (_peer, type, data) => {
            settlementFrames.push(frameBytes(pm, type, data));
            return true;
        } }
    };
    let cursor = 0;
    while(cursor < Buffer.byteLength(bodyJson, 'utf8')) {
        await rootStore.handleRowsReq.call(responseCtx, { sender: 'sink', data: {
            network: 'mainnet', row_root: commitment.rowRoot, cursor
        } });
        cursor += Math.max(1, Math.floor((LIMIT - 8192 - 1024) * 3 / 4));
    }
}

describe('rootframe configured payload acceptance', function () {
    afterEach(function () { sinon.restore(); });

    it('settles a stranded 525-row batch without building an oversized upgrade, reconnect, or convergence frame', async function () {
        const identity = new ValidatorIdentity(
            crypto.createHash('sha256').update('rootframe-payload-acceptance').digest('hex'));
        const pm = new PeerManager(config(), { setP2pPeer: async () => {} });
        pm.setIdentity(identity);
        const sink = { readyState: WebSocket.OPEN, bufferedAmount: 0,
            send: sinon.stub(), close: sinon.stub() };
        pm.peers.set('sink', { ws: sink, state: 'open', validatorAddr: 'sink' });
        const errors = sinon.stub(getLogger(), 'error');
        expectRefusalFrames(pm, identity, sink, errors);
        const state = settlementFixture();
        expect(await state.ctx.runSignedRootReconciliation()).to.equal(1);
        expect(state.held.status).to.equal('anchored');
        await collectSettlementFrames(pm, state);
        expect(state.settlementFrames).not.to.be.empty;
        expect(Math.max(...state.settlementFrames)).to.be.at.most(LIMIT);
    });
});
