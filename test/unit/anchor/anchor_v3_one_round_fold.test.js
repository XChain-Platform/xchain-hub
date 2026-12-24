'use strict';

// Copyright © 2025-2026 Dankest, LLC
// Based on XChain Platform by Dankest, LLC - https://dankest.llc
//
// SPDX-License-Identifier: AGPL-3.0-or-later

const { expect } = require('chai');
const StateAnchorPublisher = require('../../../src/anchor/publisher');
const ar = require('../../../src/consensus/gates/anchor_reward_gate.js');
const { XANC_SIGN_REQ, XANCPUB_SIGN_REQ } = require('../../../src/anchor/publisher/constants.js');
const { CP_ROW, buildMesh, v0Order, startAll, registerMeshHooks } = require('../../helpers/anchor_mesh.js');
const canonicalVectors = require('../../fixtures/anchor_canonical_vectors.json');

function section(chain, sig){
    return Object.assign({}, CP_ROW, {
        chain,
        validator_signatures: JSON.stringify([{ pubkey: sig + 'pk', sig: sig + 'sg' }])
    });
}

function walkSections(wire){
    let fields = wire.split('|');
    let count = Number(fields[4]);
    let i = 5, sections = [];
    for(let n = 0; n < count; n++){
        let start = i;
        i += 12;
        let sigCount = Number(fields[i++]);
        let sigs = [];
        for(let s = 0; s < sigCount; s++) sigs.push({ pubkey: fields[i++], sig: fields[i++] });
        sections.push({ chain: fields[start], sigs });
    }
    return { fields, sections, next: i };
}

function archiveCount(wire){
    let parsed = walkSections(wire);
    return Number(parsed.fields[parsed.next]);
}

function vectorSections(bundle, decoyWrapper){
    return bundle.sections.map(row => ({
        ...row,
        validator_signatures: JSON.stringify(decoyWrapper && row.chain === 'BTC'
            ? [{ pubkey: 'decoy-pubkey', sig: 'decoy-signature' }]
            : row.validator_signatures)
    }));
}

function vectorArchive(bundle, crc){
    const wrapper = bundle.sections.find(row => row.chain === 'BTC');
    return {
        wrapperSectionIndex: bundle.wrapper_section_index,
        batchSeq: bundle.match_batch_seq,
        count: bundle.match_count,
        crc,
        chunks: [bundle.archive_b64],
        signatures: wrapper.validator_signatures
    };
}

async function publishFoldedGroups(groups, archiveBody = 'body'){
    let pub = Object.create(StateAnchorPublisher.prototype);
    let wires = [], archiveAvailable = true;
    pub.identity = { getPubkeyHex: () => 'aa' };
    pub._bundlesOversize = 0;
    pub._foldArchiveDroppedOversize = 0;
    pub.getActiveOraclePublishPubkeys = async () => ['aa'];
    pub.splitBundle = () => ({ bundles: groups, oversize: [] });
    pub.hub = { resolveDogeLatestBlock: async () => 0 };
    pub.suppressLegacyArchiveLeg = () => {};
    pub.bundlePublisherOrder = async () => ['aa'];
    pub.standsDownFromBundle = () => false;
    pub.bundleHeldByIntent = async () => false;
    pub.getLiveArchiveIntent = async () => null;
    pub.collectFoldArchive = async () => archiveAvailable ? { result: Promise.resolve({
        wrapperSectionIndex: 0, batchSeq: 0, count: 1, crc: '0',
        chunks: [archiveBody], headChars: archiveBody.length, signatures: []
    }) } : null;
    pub.armFoldArchiveRound = () => {};
    pub.collectBundleAttestation = async () => ({ attested: false, attestSigs: [] });
    pub.sendBundle = async (signer, group, payload) => {
        wires.push(payload);
        return { txid: 'txid' + wires.length };
    };
    pub.bundleResultTxid = result => result.txid;
    pub.stampBundleSections = async () => {};
    pub.completeFoldArchive = async archive => { if(archive) archiveAvailable = false; };
    pub.noteBundlePublished = () => {};
    pub.recordBundleReward = () => {};
    pub.announceBundleDone = () => {};
    let sections = groups.flat();
    await pub.publishNetworkBundles({}, 'regtest', sections, 100, false, [], { rows: 0 });
    return { wires, pub };
}

const FOLD_ENV = 'XC_ANCHOR_FOLD_REGTEST_ACTIVATION';
let priorFoldEnv;
let priorReward;
let priorDerive;

function registerFoldHooks(){
    afterEach(function () {
        if(priorFoldEnv === undefined) delete process.env[FOLD_ENV];
        else process.env[FOLD_ENV] = priorFoldEnv;
        ar.ANCHOR_REWARD_ACTIVATION.regtest = priorReward;
        ar.ANCHOR_REWARD_DERIVE_ACTIVATION.regtest = priorDerive;
    });
    registerMeshHooks();
    beforeEach(function () {
        priorFoldEnv = process.env[FOLD_ENV];
        priorReward = ar.ANCHOR_REWARD_ACTIVATION.regtest;
        priorDerive = ar.ANCHOR_REWARD_DERIVE_ACTIVATION.regtest;
        process.env[FOLD_ENV] = 'armed';
        ar.ANCHOR_REWARD_ACTIVATION.regtest = 0;
        ar.ANCHOR_REWARD_DERIVE_ACTIVATION.regtest = 0;
    });
}

async function foldedBackfillArgs(ids){
    let pub = Object.create(StateAnchorPublisher.prototype);
    let forwarded;
    pub.markArchiveSent = async () => {};
    pub.broadcastArchiveChunks = async () => 0;
    pub.archiveBackfillIds = () => ids;
    pub.backfillBatch = async (...args) => { forwarded = args; };
    pub.settleArchiveIntent = async () => {};
    pub.announceArchiveFinalized = () => {};
    await pub.completeFoldArchive(
        { cp: { network: 'regtest' }, batchSeq: 4 }, { broadcastFn: async () => {} }, 'txid4');
    return forwarded;
}

describe('ANCHOR v3 one-round archive fold wire', function () {
    registerFoldHooks();

    it('builds the v3 archive fields after the sections and replaces only the wrapper signatures', function () {
        let pub = Object.create(StateAnchorPublisher.prototype);
        let archive = {
            wrapperSectionIndex: 0, batchSeq: 42, count: 17,
            crc: '9C4E1B22', chunks: ['body'],
            signatures: [{ pubkey: 'B', sig: 'BS' }, { pubkey: 'a', sig: 'As' }]
        };
        let wire = pub.buildV3Payload({ network: 'regtest', snapshot_block: 100 },
            [section('ltc', 'l'), section('btc', 'b')], archive, 'publisher', []);
        let parsed = walkSections(wire);
        expect(parsed.fields.slice(0, 5)).to.deep.equal(['ANCHOR', '3', 'regtest', '100', '2']);
        expect(parsed.sections.map(s => s.chain)).to.deep.equal(['BTC', 'LTC']);
        expect(parsed.sections[0].sigs).to.deep.equal([{ pubkey: 'a', sig: 'as' }, { pubkey: 'b', sig: 'bs' }]);
        expect(parsed.sections[1].sigs).to.deep.equal([{ pubkey: 'lpk', sig: 'lsg' }]);
        expect(parsed.fields.slice(parsed.next, parsed.next + 7))
            .to.deep.equal(['1', '0', '42', '17', '9c4e1b22', '1', 'body']);
    });

    it('supports an explicit empty-section header and ARCHIVE_COUNT 0', function () {
        let pub = Object.create(StateAnchorPublisher.prototype);
        expect(pub.buildV3Payload({ network: 'regtest', snapshot_block: 321 }, [], null, 'pub', []))
            .to.equal('ANCHOR|3|regtest|321|0|0|pub|0');
    });

    it('backfills every row family carried by the folded archive', async function () {
        let ids = {
            matchIds: ['matches'], callIds: ['calls'], rewardIds: ['rewards'],
            bridgeIds: ['bridges'], policyIds: ['policies'], checkpointIds: ['checkpoints'],
            priceIds: ['prices'], tombstoneIds: ['tombstones']
        };
        let forwarded = await foldedBackfillArgs(ids);
        expect(forwarded).to.deep.equal([
            4, ids.matchIds, 'txid4', ids.callIds, ids.rewardIds,
            ids.bridgeIds, ids.policyIds, ids.checkpointIds, ids.priceIds, ids.tombstoneIds
        ]);
    });

    it('backfills list rows carried by the folded archive', async function () {
        let ids = {
            matchIds: ['matches'], callIds: ['calls'], rewardIds: ['rewards'],
            bridgeIds: ['bridges'], policyIds: ['policies'], checkpointIds: ['checkpoints'],
            priceIds: ['prices'], tombstoneIds: ['tombstones'], listIds: ['lists']
        };
        let forwarded = await foldedBackfillArgs(ids);
        expect(forwarded).to.deep.equal([
            4, ids.matchIds, 'txid4', ids.callIds, ids.rewardIds,
            ids.bridgeIds, ids.policyIds, ids.checkpointIds, ids.priceIds, ids.tombstoneIds,
            ids.listIds
        ]);
    });
});

describe('ANCHOR v3 one-round archive fold wire', function () {
    it('matches both canonical v3 vectors through the live builder', function () {
        const pub = Object.create(StateAnchorPublisher.prototype);
        const bundle = canonicalVectors.fixture.bundle_v3;
        const sections = vectorSections(bundle, false);
        const header = { network: bundle.network, snapshot_block: bundle.snapshot_block };
        expect(pub.buildV3Payload(header, sections, null, bundle.publisher, bundle.attest_sigs))
            .to.equal(canonicalVectors.vectors.v3_no_archive);
        expect(pub.buildV3Payload(null, sections, null, bundle.publisher, bundle.attest_sigs))
            .to.equal(canonicalVectors.vectors.v3_no_archive);

        const decoySections = vectorSections(bundle, true);
        expect(pub.buildV3Payload(header, decoySections, vectorArchive(bundle, bundle.batch_crc32),
            bundle.publisher, bundle.attest_sigs)).to.equal(canonicalVectors.vectors.v3);
        expect(pub.buildV3Payload(header, decoySections,
            vectorArchive(bundle, bundle.batch_crc32.toUpperCase()), bundle.publisher, bundle.attest_sigs))
            .to.equal(canonicalVectors.vectors.v3);
    });
});

describe('ANCHOR v3 one-round archive fold publication', function () {
    registerFoldHooks();

    it('publishes one folded transaction and retires the separate archive reward', async function () {
        let bus = buildMesh(1, { stakeWeighted: true, checkpointCommitment: true, dogeBlock: 100 });
        let node = bus.nodes[0];
        await startAll(bus);
        await node.pub.flush();
        expect(node.published).to.have.length(1);
        expect(node.published[0].split('|')[1]).to.equal('3');
        expect(archiveCount(node.published[0])).to.equal(1);
        expect(node.db.matches[0].batch_seq).to.equal(0);
        expect(node.rewards.filter(r => r.type === 'anchor_bundle')).to.have.length(1);
        expect(node.rewards.filter(r => r.type === 'anchor_archive')).to.have.length(0);
    });

    it('co-signs the archive through the bundle attestation request in a multi-node round', async function () {
        let bus = buildMesh(4, { stakeWeighted: true, checkpointCommitment: true, dogeBlock: 100 });
        await startAll(bus);
        let leader = v0Order(bus)[0];
        let messages = [];
        let broadcast = leader.pub.peerManager.broadcast.bind(leader.pub.peerManager);
        leader.pub.peerManager.broadcast = (type, data) => {
            messages.push({ type, data });
            return broadcast(type, data);
        };
        await leader.pub.flush();
        expect(leader.published).to.have.length(1);
        expect(archiveCount(leader.published[0])).to.equal(1);
        expect(messages.filter(m => m.type === XANC_SIGN_REQ)).to.have.length(0);
        let requests = messages.filter(m => m.type === XANCPUB_SIGN_REQ);
        expect(requests).to.have.length(1);
        expect(requests[0].data.archive).to.include({ batch_seq: 0, wrapper_section_index: 0 });
        expect(walkSections(leader.published[0]).sections[0].sigs).to.have.length(3);
    });
});

describe('ANCHOR v3 one-round archive fold liveness', function () {
    registerFoldHooks();

    it('ships checkpoints on the archive sub-deadline with ARCHIVE_COUNT 0', async function () {
        let bus = buildMesh(1, { stakeWeighted: true, checkpointCommitment: true, dogeBlock: 100 });
        let node = bus.nodes[0];
        node.pub.archiveFoldSubdeadlineMs = 10;
        node.pub.buildFoldArchiveSection = () => new Promise(() => {});
        await startAll(bus);
        await node.pub.flush();
        expect(node.published).to.have.length(1);
        expect(node.published[0].split('|')[1]).to.equal('3');
        expect(archiveCount(node.published[0])).to.equal(0);
        expect(node.db.checkpoints[0].anchor_txid).to.equal('txid1');
        expect(node.db.matches[0].batch_seq).to.equal(null);
    });

    it('publishes every byte-budget group this cycle and folds the archive into exactly one', async function () {
        let btc = section('BTC', 'b'), ltc = section('LTC', 'l');
        let fittingResult = await publishFoldedGroups([[btc, ltc]]);
        let fitting = fittingResult.wires;
        expect(fitting).to.have.length(1);
        expect(walkSections(fitting[0]).sections.map(s => s.chain)).to.deep.equal(['BTC', 'LTC']);
        expect(archiveCount(fitting[0])).to.equal(1);

        let splitResult = await publishFoldedGroups([[btc], [ltc]]);
        let split = splitResult.wires;
        expect(split).to.have.length(2);
        expect(split.flatMap(wire => walkSections(wire).sections.map(s => s.chain)))
            .to.deep.equal(['BTC', 'LTC']);
        expect(split.map(archiveCount)).to.deep.equal([1, 0]);

        let dropped = await publishFoldedGroups([[btc, ltc]], 'x'.repeat(9000));
        expect(dropped.wires).to.have.length(1);
        expect(archiveCount(dropped.wires[0])).to.equal(0);
        expect(dropped.pub._foldArchiveDroppedOversize).to.equal(1);
        expect(dropped.pub._bundlesOversize).to.equal(0);
    });
});

// A folded archive section and the indexer's content-key getarchiveanchor reply for it.
const FOLD_ARCHIVE = { cp: { chain: 'BTC', network: 'regtest', block_index: 1, checkpoint_seq: 2 }, batchSeq: 7, crc: '0a1b2c3d', count: 5, chunks: ['c0'] };
function foldArchiveReply(params, extra){
    return Object.assign({ exists: true, status: 'valid', version: 3, author: params.author,
        checkpoint_chain: params.chain, checkpoint_network: params.network, block_index: params.block_index,
        checkpoint_seq: params.checkpoint_seq, match_batch_seq: 7, match_count: params.match_count,
        batch_crc32: params.batch_crc32, total_chunks: 1 }, extra);
}
describe('ANCHOR v3 one-round archive fold guard', function () {
    registerFoldHooks();

    it('guards a folded spend by row attributes rather than the version byte', async function () {
        let pub = new StateAnchorPublisher({ db: {}, p2pConfig: { DOGE_ADDRESS: 'Dpub1' } });
        let txid = 'ab'.repeat(32);
        pub.indexers = { DOGE: { url: 'http://doge-indexer' } };
        let asked = [];
        pub.indexerCall = async (coin, method, params) => {
            asked.push({ method, params });
            return method === 'getanchoraction'
                ? { exists: true, status: 'valid', version: params.version, txid,
                    checkpoint_chain: params.chain, checkpoint_network: params.network,
                    block_index: params.block_index, checkpoint_seq: params.checkpoint_seq }
                : foldArchiveReply(params, { version: 91, txid });
        };
        let found = await pub.findExistingFoldedBundle([
            { chain: 'BTC', network: 'regtest', block_index: 1, checkpoint_seq: 2 }
        ], FOLD_ARCHIVE);
        expect(found).to.deep.equal({ exists: true, txid, version: 3 });
        expect(asked.find(a => a.method === 'getanchoraction').params.version).to.equal(3);
    });

    it('rejects indexer rows that do not match the requested folded row attributes', async function () {
        let pub = new StateAnchorPublisher({ db: {}, p2pConfig: { DOGE_ADDRESS: 'Dpub1' } });
        let txid = 'ab'.repeat(32);
        let section = { chain: 'BTC', network: 'regtest', block_index: 1, checkpoint_seq: 2 };
        pub.indexers = { DOGE: { url: 'http://doge-indexer' } };
        let mismatch;
        pub.indexerCall = async (coin, method, params) => {
            let row = method === 'getanchoraction'
                ? { exists: true, status: 'valid', version: 3, txid,
                checkpoint_chain: params.chain, checkpoint_network: params.network,
                block_index: params.block_index, checkpoint_seq: params.checkpoint_seq }
                : foldArchiveReply(params, { txid });
            if(mismatch && mismatch.method === method) row[mismatch.field] = mismatch.value;
            return row;
        };
        let cases = [
            ['getanchoraction', 'checkpoint_chain', 'LTC'],
            ['getanchoraction', 'checkpoint_network', 'mainnet'],
            ['getanchoraction', 'block_index', 999],
            ['getanchoraction', 'checkpoint_seq', 999],
            ['getarchiveanchor', 'match_batch_seq', 999],
            ['getarchiveanchor', 'match_batch_seq', null],
            ['getarchiveanchor', 'author', 'Dother']
        ];
        for(let [method, field, value] of cases){
            mismatch = { method, field, value };
            let error;
            try { await pub.findExistingFoldedBundle([section], FOLD_ARCHIVE); }
            catch(e){ error = e; }
            expect(error, field).to.be.an('error');
        }
    });
});

describe('ANCHOR v3 one-round archive fold section version', function () {
    registerFoldHooks();

    it('refuses a v1 archive head or other non-v3 row as an existing folded section', async function () {
        let pub = new StateAnchorPublisher({ db: {}, p2pConfig: { DOGE_ADDRESS: 'Dpub1' } });
        let section = { chain: 'BTC', network: 'regtest', block_index: 1, checkpoint_seq: 2 };
        pub.indexers = { DOGE: { url: 'http://doge-indexer' } };
        let answer;
        pub.indexerCall = async (coin, method, params) => Object.assign({
            exists: true, status: 'valid', txid: 'cd'.repeat(32),
            checkpoint_chain: params.chain, checkpoint_network: params.network,
            block_index: params.block_index, checkpoint_seq: params.checkpoint_seq
        }, answer);
        for(let version of [1, 0, undefined]){
            answer = { version };
            let error, found;
            try { found = await pub.findExistingFoldedBundle([section], null); }
            catch(e){ error = e; }
            expect(found, 'v' + version).to.equal(undefined);
            expect(error, 'v' + version).to.be.an('error');
        }
        answer = { exists: false, txid: null };
        expect(await pub.findExistingFoldedBundle([section], null)).to.equal(null);

        answer = { version: 1 };
        pub.getAnchorIntent = async () => ({ intent_at: 'now' });
        pub.anchorIntentHolds = () => true;
        expect(await pub.bundleHeldByIntent([section], 'BTC', 'regtest', 1, true)).to.equal(true);
    });
});

describe('ANCHOR v3 one-round archive fold reward', function () {
    registerFoldHooks();

    it('accepts v3 only for the surviving anchor_bundle reward family', function () {
        let pub = new StateAnchorPublisher({ db: {}, p2pConfig: {} });
        let payload = {
            network: 'regtest', snapshot_block: 100,
            reward_type: 'anchor_bundle', chain: 'BTC', publisher: 'aa', sig_pubkey: 'bb',
            doge_anchor_txid: '01'.repeat(32), round_reference: 100,
            anchor_version: 3, block_index: 9, checkpoint_seq: 10,
            attest_sigs: [{ pubkey: 'aa', sig: 'cc' }]
        };
        expect(pub.federatedRewardTuple(payload)).to.include({ rewardType: 'anchor_bundle', version: 3 });
        expect(pub.federatedRewardTuple(Object.assign({}, payload, { reward_type: 'anchor_archive' }))).to.equal(null);
    });
});
