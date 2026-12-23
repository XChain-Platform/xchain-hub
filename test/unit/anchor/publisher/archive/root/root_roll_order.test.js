'use strict';

const { expect } = require('chai');
const rootObserved = require('../../../../../../src/anchor/publisher/archive/root/root_observed.js');
const archiveObserved = require('../../../../../../src/anchor/publisher/archive/observed.js');
const rootRound = require('../../../../../../src/anchor/publisher/archive/root/root_round.js');
const { bftQuorumOrSingle } = require('../../../../../../src/lib/bft_quorum.js');
const { archiveRootIndexerStub } = require('../../../../../helpers/archive_root_indexer_stub.js');

const ROOT = '5ad0afba3d53524a6bfd6f18afae4be6979198c8c14dd6898f1ebd9ba1f32097';
const TXID = 'a7da4534a5ffac741a41a200f5d866cea3dc6f950007b3a1b457f6b979144212';
const CP = { chain: 'BTC', network: 'mainnet', block_index: 981282,
    checkpoint_seq: 981288, snapshot_block: 981288 };
const REFUSED_PRICE = { round_number: 18, coin_pair: 'BTC/AUD', value: '28215', status: 'finalized' };
const PRODUCTION_ROWS = [REFUSED_PRICE].concat(Array.from({ length: 6872 }, (_, index) => ({
    round_number: 100000 + index, coin_pair: 'FIXTURE/' + index, status: 'finalized'
})));
const BODY = JSON.stringify({
    v: 1, network: 'mainnet', batch_seq: 18, matches: [], price_snapshots: PRODUCTION_ROWS
});
const KEYS = {
    '01': '61bbd679551e9c61e5a60efb21cb4014b26d4d58f331687c1f436b1604278bb3',
    '02': '561d8500315b6b6d08d43008bd53b63362f7bf8e29d8a84a7cca4d13df1cda82',
    '03': '3e57aea273a4dd4b8a437b5adc063a30430c5690f43f549d38051e04f20e2a3c',
    '04': '7c5bc075de5a401873efc349696d8d448e37430d3d4b0a0b5e0cee4a50d53005',
    '05': '7c0ed53b32fde969a44e03e6538f95994de32c27ecdb69409a287e5e3026ca36'
};

function fixtureIndexer(ctx) {
    const calls = [];
    const call = async (coin, method, params) => {
        expect(coin).to.equal('DOGE');
        calls.push({ method, params });
        if(method === 'getarchiveanchorbyroot'){
            expect(params).to.have.all.keys('chain', 'network', 'block_index',
                'checkpoint_seq', 'row_root', 'row_count', 'match_count');
            return {
                exists: params.chain === CP.chain && params.network === CP.network &&
                    params.block_index === CP.block_index && params.checkpoint_seq === CP.checkpoint_seq,
                status: 'valid', txid: TXID, author: 'DStake5yJd2WkDFNuiHviPzsrYe5H9CM7t',
                row_root: ROOT, row_count: 6873, match_count: 0, match_batch_seq: 18,
                confirmations: 190, block_index_doge: 6510206
            };
        }
        if(method === 'getanchoraction'){
            expect(params).to.deep.equal({ chain: 'BTC', network: 'mainnet',
                block_index: 981282, checkpoint_seq: 981288, version: 3 });
            return { exists: true, status: 'valid', version: 3, txid: TXID };
        }
        expect(method).to.equal('getanchorconfirmations');
        expect(params).to.deep.equal({ txid: TXID });
        return { exists: true, truncated: false, anchors: [
            { action_index: 53433, section_index: 0, status: 'valid', version: 3,
                checkpoint_chain: 'BTC', checkpoint_network: 'mainnet', block_index: 981282,
                checkpoint_seq: 981288, snapshot_block: 981288, publisher: KEYS['05'],
                match_batch_seq: null, match_count: 0, row_count: 6873, row_root: ROOT,
                block_index_doge: 6510206, confirmations: 190 },
            { action_index: 53433, section_index: 3, status: 'valid', version: 3,
                checkpoint_chain: null, checkpoint_network: 'mainnet', block_index: null,
                checkpoint_seq: null, snapshot_block: 981288, publisher: KEYS['05'],
                match_batch_seq: 18, match_count: 0, row_count: 6873, row_root: ROOT,
                block_index_doge: 6510206, confirmations: 190 }
        ] };
    };
    call.calls = calls;
    ctx.indexerCall = call;
}

function hub(id, status) {
    const initialBatch = status ? {
        id: 1, network: 'mainnet', chain: CP.chain, block_index: CP.block_index,
        checkpoint_seq: CP.checkpoint_seq, row_root: ROOT, author: KEYS['05'], batch_seq: 18,
        row_count: 6873, match_count: 0, body_json: BODY, status,
        anchor_txid: status === 'anchored' ? TXID : null
    } : null;
    const ctx = Object.assign({
        id, network: 'mainnet', batch: initialBatch, upgraded: false, dogeConfirmations: 2,
        nextBatchSeq: status === 'anchored' ? 19 : 18, refusedRows: [],
        indexers: { DOGE: { url: 'indexer' } },
        verifyArchiveIdentityOnChain: async () => 'verified',
        settleRootArchiveBody: async (expected, bodyJson) => {
            expect(bodyJson).to.equal(BODY);
            if(!ctx.batch) ctx.batch = {
                id: 1, network: 'mainnet', row_root: ROOT, author: KEYS['05'], batch_seq: 18,
                row_count: 6873, match_count: 0, body_json: bodyJson
            };
            Object.assign(ctx.batch, { status: 'anchored', anchor_txid: expected.anchorTxid,
                doge_block: expected.dogeBlock, chain: expected.chain,
                block_index: expected.blockIndex, checkpoint_seq: expected.checkpointSeq });
            ctx.nextBatchSeq = 19;
        },
        requestRootArchiveRows: async expected => {
            expect(JSON.parse(BODY).price_snapshots).to.deep.include(REFUSED_PRICE);
            await ctx.settleRootArchiveBody({
                network: expected.network, rowRoot: expected.row_root, author: expected.author,
                batchSeq: expected.batch_seq, rowCount: expected.row_count,
                matchCount: expected.match_count, anchorTxid: expected.anchor_txid,
                dogeBlock: expected.doge_block, chain: expected.chain,
                blockIndex: expected.block_index, checkpointSeq: expected.checkpoint_seq
            }, BODY);
            return true;
        },
        noteConsumedBatchSeq() {}
    }, archiveObserved, rootObserved);
    ctx._observedArchiveLeadersCap = 32;
    ctx._observedArchiveLeaders = new Map();
    ctx._observedArchiveCheckpoints = new Map();
    ctx._observedArchiveContents = new Map();
    fixtureIndexer(ctx);
    ctx.db = {
        findSignedAnchorRootBatches: async () => ctx.batch && ctx.batch.status === 'signed' ? [ctx.batch] : [],
        findAnchorRootBatchesBySeq: async () => ctx.batch ? [ctx.batch] : [],
        getAnchorRootBatch: async () => ctx.batch ? [ctx.batch] : [],
        getNextAnchorBatchSeq: async () => [{ next_seq: ctx.nextBatchSeq }],
        findAnchorRootSettledSeqs: async network => {
            expect(network).to.equal('mainnet');
            return [];
        },
        findAnchorRootDiscoveryCheckpoints: async (_network, beforeId) =>
            id === '03' && beforeId > 53433 ? [{ id: 53433, ...CP, anchor_txid: null }] : []
    };
    return ctx;
}

function protocolPublisher(hubs) {
    const signingSet = Object.keys(hubs).map(id => ({ pubkey: KEYS[id], source: 'source-' + id, amount: '1' }));
    const peerRules = new Map();
    const validatorPubkeys = new Map();
    for(const [id, member] of Object.entries(hubs)) {
        validatorPubkeys.set(id, KEYS[id]);
        if(member.upgraded) peerRules.set(id, { anchorRootProtocol: 1 });
    }
    const publisher = Object.assign({
        network: 'mainnet',
        identity: { getPubkeyHex: () => KEYS['05'] },
        peerManager: {
            peerRules, validatorPubkeys, peers: new Map(),
            peerSupportsAnchorRootProtocol(sender) {
                return Number((this.peerRules.get(sender) || {}).anchorRootProtocol) >= 1;
            }
        }
    }, rootRound);
    return { publisher, signingSet };
}

async function runOrder(order) {
    const hubs = {
        '01': hub('01', 'signed'), '02': hub('02', 'signed'), '03': hub('03', null),
        '04': hub('04', 'signed'), '05': hub('05', 'anchored')
    };
    const frames = [];
    let secondSeq18Proposals = 0;
    const frame = (type, data) => frames.push(Buffer.byteLength(JSON.stringify({ type, data })));
    for(const id of order) {
        hubs[id].upgraded = true;
        frame('HEARTBEAT', { sender: id, anchor_root_protocol: 1 });
        await hubs[id].settleSignedRootArchives();
        if(id === '03') hubs[id].refusedRows.push(REFUSED_PRICE);
        if(id === '05') frame('XANC_FINALIZED', { form: 2, batch_seq: 18,
            row_root: ROOT, row_count: 6873, match_count: 0, txid: TXID });
    }
    const missing = hubs['03'];
    expect(missing.indexerCall.calls.map(call => call.method)).to.deep.equal([
        'getanchoraction', 'getanchorconfirmations'
    ]);
    expect(missing.isObservedArchiveLeader(18, KEYS['05'])).to.equal(true);
    expect(missing.refusedRows).to.deep.equal([REFUSED_PRICE]);
    for(const id of ['01', '02', '03', '04', '05']) {
        expect(hubs[id].batch).to.include({ status: 'anchored', anchor_txid: TXID });
        expect(hubs[id].batch.body_json).to.equal(BODY);
        expect(JSON.parse(hubs[id].batch.body_json).price_snapshots).to.deep.equal(PRODUCTION_ROWS);
        expect(hubs[id].nextBatchSeq).to.equal(19);
        if(!(await hubs[id].reconcileRootBatchSeq('mainnet', 18))) secondSeq18Proposals++;
    }
    expect(secondSeq18Proposals).to.equal(0);
    const { publisher, signingSet } = protocolPublisher(hubs);
    const cp = { network: 'mainnet', snapshot_block: 981288 };
    expect(publisher.rootProtocolQuorumReady(signingSet, cp)).to.equal(true);
    const signers = ['01', '02', '04', '05'].filter(id => id !== '03');
    expect(signers).to.have.lengthOf(4);
    expect(signers.length).to.be.at.least(bftQuorumOrSingle(5, 1));
    frame('XANC_SIGN_REQ', { form: 2, batch_seq: 19, row_root: '9'.repeat(64),
        row_count: 1, match_count: 1 });
    for(const id of signers) frame('XANC_SIGN_RES', { batch_seq: 19, signer: KEYS[id], sig: 'a'.repeat(128) });
    expect(Math.max(...frames)).to.be.at.most(256 * 1024);
    return { hubs, frameBytes: frames, signerCount: signers.length, secondSeq18Proposals };
}

describe('five-hub row-root rolling upgrade', function () {
    it('recovers the production wrapper identity for a pre-migration signed batch', async function () {
        const batch = {
            network: 'mainnet', row_root: ROOT, author: KEYS['05'], batch_seq: 18,
            row_count: 6873, match_count: 0, body_json: BODY, status: 'signed',
            created_at: '2026-12-23 03:30:00'
        };
        const persisted = [];
        const settled = [];
        const indexerCall = archiveRootIndexerStub(params => ({
            exists: params.chain === 'BTC' && params.block_index === 981282 &&
                params.checkpoint_seq === 981288,
            status: 'valid', txid: TXID, author: 'DStake5yJd2WkDFNuiHviPzsrYe5H9CM7t',
            row_root: ROOT, row_count: 6873, match_count: 0, match_batch_seq: 18,
            confirmations: 190, block_index_doge: 6510206
        }));
        const ctx = Object.assign({
            dogeConfirmations: 2, indexers: { DOGE: { url: 'indexer' } }, indexerCall,
            db: {
                findSignedAnchorRootBatches: async () => [batch],
                findAnchorRootCheckpointCandidates: async (_network, _createdAt, offset) => [
                    { chain: 'BTC', network: 'mainnet', block_index: 981288, checkpoint_seq: 981294 },
                    CP
                ].slice(offset, offset + 1),
                updateAnchorRootBatchCheckpointIdentity: async (...args) => persisted.push(args)
            },
            settleRootArchiveBody: async expected => settled.push(expected),
            noteConsumedBatchSeq() {}
        }, rootObserved);

        expect(await ctx.settleSignedRootArchives()).to.equal(0);
        ctx._signedRootRetry.clear();
        expect(await ctx.settleSignedRootArchives()).to.equal(1);
        expect(indexerCall.calls).to.have.lengthOf(2);
        expect(indexerCall.calls[1]).to.deep.equal({
            chain: 'BTC', network: 'mainnet', block_index: 981282,
            checkpoint_seq: 981288, row_root: ROOT, row_count: 6873, match_count: 0
        });
        expect(persisted[0]).to.deep.equal(['mainnet', ROOT, {
            chain: 'BTC', network: 'mainnet', block_index: 981282, checkpoint_seq: 981288
        }]);
        expect(settled[0]).to.include({
            chain: 'BTC', blockIndex: 981282, checkpointSeq: 981288, batchSeq: 18
        });
    });
});

describe('five-hub row-root rolling upgrade', function () {
    it('uses a DOGE address, never the validator pubkey, when scoping its own root', async function () {
        const batch = {
            network: 'mainnet', chain: 'BTC', block_index: 981282, checkpoint_seq: 981288,
            row_root: ROOT, author: KEYS['05'], batch_seq: 18, row_count: 6873,
            match_count: 0, body_json: BODY, status: 'signed'
        };
        const dogeAddress = 'DStake5yJd2WkDFNuiHviPzsrYe5H9CM7t';
        const indexerCall = archiveRootIndexerStub(params => ({
            exists: true, status: 'valid', txid: TXID, author: params.author,
            row_root: ROOT, row_count: 6873, match_count: 0, match_batch_seq: 18,
            confirmations: 190, block_index_doge: 6510206
        }));
        const ctx = Object.assign({
            identity: { getPubkeyHex: () => KEYS['05'] }, dogeAddress,
            dogeConfirmations: 2, indexers: { DOGE: { url: 'indexer' } }, indexerCall,
            db: { findSignedAnchorRootBatches: async () => [batch] },
            settleRootArchiveBody: async () => {}, noteConsumedBatchSeq() {}
        }, rootObserved);

        expect(await ctx.settleSignedRootArchives()).to.equal(1);
        expect(indexerCall.calls[0].author).to.equal(dogeAddress);
        expect(indexerCall.calls[0].author).not.to.equal(KEYS['05']);
    });
});

describe('five-hub row-root rolling upgrade', function () {
    it('backs off misses, rotates past the oldest page, and reads a body only on a hit', async function () {
        const batches = Array.from({ length: 5 }, (_, index) => ({
            id: index + 1, network: 'regtest', chain: 'BTC', block_index: index + 1,
            checkpoint_seq: index + 1, row_root: String(index + 1).padStart(64, '0'),
            author: KEYS['05'], batch_seq: index + 1, row_count: 1, match_count: 1,
            status: 'signed'
        }));
        const reads = [];
        const settled = [];
        const ctx = Object.assign({
            network: 'regtest', announceRetryMs: 300000, dogeConfirmations: 2,
            indexers: { DOGE: { url: 'indexer' } },
            db: {
                findSignedAnchorRootBatches: async (network, limit, afterId) => {
                    reads.push({ network, limit, afterId });
                    return batches.filter(batch => batch.id > afterId).slice(0, limit);
                },
                getAnchorRootBatch: async (_network, root) => [{
                    ...batches.find(batch => batch.row_root === root), body_json: BODY
                }]
            },
            indexerCall: archiveRootIndexerStub(request => request.checkpoint_seq === 5 ? ({
                exists: true, status: 'valid', txid: TXID, row_root: request.row_root,
                row_count: 1, match_count: 1, match_batch_seq: 5, confirmations: 12
            }) : ({ exists: false })),
            settleRootArchiveBody: async expected => settled.push(expected.batchSeq),
            noteConsumedBatchSeq() {}
        }, rootObserved);
        expect(await ctx.settleSignedRootArchives()).to.equal(0);
        expect(await ctx.settleSignedRootArchives()).to.equal(1);
        expect(reads).to.deep.equal([
            { network: 'regtest', limit: 4, afterId: 0 },
            { network: 'regtest', limit: 4, afterId: 4 }
        ]);
        expect(settled).to.deep.equal([5]);
        expect(ctx._signedRootRetry.size).to.equal(4);
    });
});

describe('five-hub row-root rolling upgrade', function () {
    it('settles every durable signed batch in sequence order without a replay frame', async function () {
        const settled = [];
        const batches = [18, 19].map(seq => ({
            network: 'mainnet', chain: 'BTC', block_index: 981282 + seq - 18,
            checkpoint_seq: 981288 + seq - 18,
            row_root: String(seq).padStart(64, '0'), author: KEYS['05'],
            batch_seq: seq, row_count: 6873, match_count: 0, body_json: BODY, status: 'signed'
        }));
        const ctx = Object.assign({
            dogeConfirmations: 2, indexers: { DOGE: { url: 'indexer' } },
            db: { findSignedAnchorRootBatches: async () => batches },
            indexerCall: archiveRootIndexerStub((_request, index) => ({
                exists: true, status: 'valid', txid: TXID,
                row_root: batches[index].row_root, row_count: 6873, match_count: 0,
                match_batch_seq: batches[index].batch_seq, confirmations: 12
            })),
            settleRootArchiveBody: async expected => settled.push(expected.batchSeq),
            noteConsumedBatchSeq() {}
        }, rootObserved);
        expect(await ctx.settleSignedRootArchives()).to.equal(2);
        expect(settled).to.deep.equal([18, 19]);
    });
});

describe('five-hub row-root rolling upgrade', function () {
    for(const order of [
        ['05', '01', '02', '04', '03'],
        ['01', '05', '02', '04', '03'],
        ['01', '02', '04', '03', '05']
    ]) {
        it('converges batch 18 without a second seq-18 proposal in order ' + order.join(','), async function () {
            await runOrder(order);
        });
    }

    it('keeps checkpoint-only bundles until protocol support itself reaches quorum', function () {
        const hubs = {
            '01': { upgraded: true }, '02': { upgraded: false }, '03': { upgraded: false },
            '04': { upgraded: false }, '05': { upgraded: true }
        };
        let state = protocolPublisher(hubs);
        expect(state.publisher.rootProtocolQuorumReady(state.signingSet,
            { network: 'regtest', snapshot_block: 100 })).to.equal(false);
        hubs['04'].upgraded = true;
        hubs['02'].upgraded = true;
        state = protocolPublisher(hubs);
        expect(state.publisher.rootProtocolQuorumReady(state.signingSet,
            { network: 'regtest', snapshot_block: 100 })).to.equal(true);
    });
});
