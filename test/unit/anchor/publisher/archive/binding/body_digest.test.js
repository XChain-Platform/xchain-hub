'use strict';

// Copyright © 2025-2026 Dankest, LLC
// SPDX-License-Identifier: AGPL-3.0-or-later

const { expect } = require('chai');
const crypto = require('crypto');
const zlib = require('zlib');
const proxyquire = require('proxyquire');
const sinon = require('sinon');
const registry = require('../../../../../../src/consensus/gate_registry.js');
const Publisher = require('../../../../../../src/anchor/publisher');
const forms = require('../../../../../../src/anchor/publisher/canonical_forms.js');
const { foldArchiveSuffix } = require('../../../../../../src/anchor/publisher/fold/wrapper_canonical.js');
const { foldArchiveSplitter } = require('../../../../../../src/anchor/publisher/fold/archive_head_budget.js');
const { crc32Hex, forgeEqualCrcJson } = require('../../../../../helpers/crc32_collision.js');
const KEY = 'anchor/publisher/archive/content_binding/body_digest_gate.ARCHIVE_BODY_DIGEST_ACTIVATION';
const sha = json => crypto.createHash('sha256').update(json, 'utf8').digest('hex');
// A BTC snapshot height just past the mainnet activation, so mainnet runs the armed path.
// Testnet uses the height just below its own activation, so it runs the legacy path.
const SNAP = 981540;
const TESTNET_BELOW = 166299;
const snapFor = network => network === 'testnet' ? TESTNET_BELOW : SNAP;
// Mainnet row roots arm below the body digest, so the DOGE tip stays one block short of the row-root
// height to keep the archive on the body-digest path.
const ROW_ROOT_DOGE_MAINNET = registry.get('anchor_row_root_activation.ANCHOR_ROW_ROOT_ACTIVATION')['DOGE:mainnet'];
const dogeTipFor = network => network === 'mainnet' ? ROW_ROOT_DOGE_MAINNET - 1 : 68000000;
const cp = network => ({ chain: 'BTC', network, block_index: 42, block_hash: 'b',
    ledger_hash: 'l', actions_hash: 'a', contract_hash: 'c', checkpoint_seq: 7, snapshot_block: snapFor(network) });
const json = '{ "network":"mainnet", "matches":[], "rewards":[{"amount":"1"}] }';
const digest = sha(json);
const body = (text, bodyDigest) => ({ batch_seq: 7, match_count: 0,
    batch_crc32: crc32Hex(text), total_chunks: 1,
    archive_b64: zlib.gzipSync(text).toString('base64url'),
    ...(bodyDigest === undefined ? {} : { body_sha256: bodyDigest }) });

function publisher(network){
    const pub = new Publisher({ db: {}, network, p2pConfig: {} });
    const checkpoint = cp(network);
    const rows = { matches: [], calls: [], rewards: [], bridges: [], policies: [], lists: [],
        checkpoints: [], prices: [], tombstones: [] };
    Object.assign(pub, {
        identity: { getPubkeyHex: () => 'aa', sign: canonical => canonical },
        network,
        peerManager: { broadcast: (type, data) => { pub.request = data; } },
        getArchivePublishPubkeys: async () => ['aa', 'bb'],
        gatherUnpublishedArchiveRows: async () => rows,
        gatherArchiveRows: async () => rows,
        latestArchiveWrapperRows: async () => [checkpoint],
        getLiveArchiveIntent: async () => null,
        archiveRoundIntentHeld: () => false,
        getNextBatchSeq: async () => 7,
        leaderBatchSeqAboveOwn: async seq => seq,
        ownArchiveSeqFloorUnknown: () => false,
        foldSeqSpentByOwnAddress: () => false,
        resolveArchiveRewardSources: async () => [],
        archiveEmptyAfterResolution: () => false,
        buildSizedArchive: async () => ({ json, count: 0 }),
        archiveRankLocked: () => false,
        archiveSigningSet: async () => [{ pubkey: 'aa' }, { pubkey: 'bb' }],
        claimArchiveWrapperSlot: async () => true,
        archiveWrapperSlotHeld: () => true,
        armArchiveRound: round => { pub.round = round; },
        checkArchiveQuorum: async () => {},
        getActiveOraclePublishPubkeys: async () => [],
    });
    pub.db.findCrossChainMatchesByBatchSeq = async () => [];
    pub.db.findCrossChainCallsByBatchSeq = async () => [];
    return pub;
}

function follower(network, request){
    const pub = publisher(network);
    const checkpoint = cp(network);
    const sign = proxyquire('../../../../../../src/anchor/publisher/archive/sign.js', {
        '../../../validators/identity.js': { verify: () => true }
    });
    const fold = proxyquire('../../../../../../src/anchor/publisher/canonical_forms.js', {
        '../../validators/identity.js': { verify: () => true }
    }).foldPublisherMethods;
    Object.assign(pub, sign, {
        hub: { resolveBtcLatestBlock: async () => snapFor(network), resolveDogeLatestBlock: async () => dogeTipFor(network) },
        archiveFollowerPubkeys: async () => ['aa', 'bb'],
        archiveSenderUnlocked: () => true,
        ownArchiveWrapper: () => checkpoint,
        verifyArchiveAgainstLocal: async () => true,
        recordObservedArchiveLeader: () => {},
        bindObservedArchiveLeader: () => {},
        noteArchiveSignReqRefusal: () => {},
        coSignArchive: async () => { pub.signed = true; },
    });
    pub.db.getStateCheckpointByChainAndNetwork = async () => [checkpoint];
    pub.db.getStateCheckpointByChain = async () => [checkpoint];
    const a = { ...request, checkpoint, sig_pubkey: 'bb', sig: 'signature', election_block: snapFor(network),
        wrapper_section_index: 0 };
    return {
        v1: async () => { await pub.handleSignReq({ data: a }); return !!pub.signed; },
        v3: () => fold.coSignFoldArchiveRequest.call(pub, { data: {
            network, snapshot_block: snapFor(network), sig_pubkey: 'bb', publisher: 'bb',
            sections: [checkpoint], archive: a
        } }, true)
    };
}

function registerCanonicalTests(){
    it('registers mainnet at BTC 981500, regtest at zero and testnet at its per-chain heights', function(){
        expect(registry.get(KEY)).to.deep.equal({
            mainnet: 981500,
            'BTC:testnet': 166300,
            'LTC:testnet': 5162100,
            'DOGE:testnet': 68166900,
            testnet: 9999999999,
            regtest: 0
        });
        expect(registry.activeAt(KEY, 'mainnet', 'BTC', 0, null)).to.equal(false);
        expect(registry.activeAt(KEY, 'mainnet', 'BTC', 981499, null)).to.equal(false);
        expect(registry.activeAt(KEY, 'mainnet', 'BTC', 981500, null)).to.equal(true);
        expect(registry.activeAt(KEY, 'regtest', 'BTC', 0, null)).to.equal(true);
        expect(registry.activeAt(KEY, 'testnet', 'BTC', 166299, null)).to.equal(false);
        expect(registry.activeAt(KEY, 'testnet', 'BTC', 166300, null)).to.equal(true);
        expect(registry.activeAt(KEY, 'testnet', null, 9999999998, null)).to.equal(false);
    });

    it('appends the suffix only when a lower-case or upper-case digest is present', function(){
        const a = { match_batch_seq: 7, match_count: 0, batch_crc32: 'ABCDEF01', total_chunks: 1 };
        expect(foldArchiveSuffix(a)).to.equal('|7|0|abcdef01|1');
        for(const key of ['body_sha256', 'BODY_SHA256'])
            expect(foldArchiveSuffix({ ...a, [key]: digest })).to.equal('|7|0|abcdef01|1|' + digest);
        expect(foldArchiveSuffix({ ...a, body_sha256: null })).to.equal('|7|0|abcdef01|1');
    });

    it('binds the optional digest in both canonical builders', function(){
        for(const canonical of [Publisher.prototype.archiveCanonical, forms.foldArchiveCanonical]){
            const legacy = canonical(cp('mainnet'), 7, 0, '12345678', 1);
            expect(canonical(cp('mainnet'), 7, 0, '12345678', 1, digest)).to.equal(legacy + '|' + digest);
        }
    });
}

function registerLeaderDigestTests(){
    for(const network of ['mainnet', 'testnet']){
        const active = network === 'mainnet';
        it('carries the leader digest in the v1 round and request on ' + network, async function(){
            const pub = publisher(network);
            expect(await pub.startArchiveRound({}, snapFor(network), false)).to.equal('round_started');
            for(const value of [pub.round, pub.request]){
                if(active) expect(value.body_sha256).to.equal(digest);
                else expect(value).not.to.have.property('body_sha256');
            }
            const legacy = pub.archiveCanonical(cp(network), 7, 0, crc32Hex(json), 1);
            expect(pub.round.canonical).to.equal(legacy + (active ? '|' + digest : ''));
            expect(pub.request.sig).to.equal(pub.round.canonical);
        });
        it('carries the leader digest in the folded round and request on ' + network, async function(){
            const pub = publisher(network);
            const round = await pub.buildFoldArchiveSection([cp(network)], network);
            const request = pub.foldArchiveRequest(round);
            for(const value of [round, request]){
                if(active) expect(value.body_sha256).to.equal(digest);
                else expect(value).not.to.have.property('body_sha256');
            }
            const legacy = forms.foldArchiveCanonical(cp(network), 7, 0, crc32Hex(json), 1);
            expect(round.canonical).to.equal(legacy + (active ? '|' + digest : ''));
            expect(request.sig).to.equal(round.canonical);
        });
    }
}

function registerFollowerDigestTests(){
    for(const version of ['v1', 'v3']){
        it(version + ' refuses a mismatched digest including an equal-CRC forged reward', async function(){
            const forged = forgeEqualCrcJson(json, archive => { archive.rewards[0].amount = '999'; });
            expect(crc32Hex(forged)).to.equal(crc32Hex(json));
            expect(sha(forged)).not.to.equal(digest);
            const result = await follower('mainnet', body(forged, digest))[version]();
            expect(Boolean(result)).to.equal(false);
        });
        it(version + ' refuses a missing active digest', async function(){
            expect(Boolean(await follower('mainnet', body(json))[version]())).to.equal(false);
        });
        it(version + ' refuses an inactive digest', async function(){
            expect(Boolean(await follower('testnet', body(json, digest))[version]())).to.equal(false);
        });
        it(version + ' accepts the exact JSON digest and the inactive legacy form', async function(){
            expect(Boolean(await follower('mainnet', body(json, digest))[version]())).to.equal(true);
            expect(Boolean(await follower('testnet', body(json))[version]())).to.equal(true);
        });
    }
}

function registerPayloadTests(){
    it('inserts the v1 head digest before the body only when present', function(){
        const pub = publisher('mainnet');
        const round = { batchSeq: 7, count: 0, crc: '12345678', chunks: ['H4sIbody'] };
        const legacy = pub.archiveHeadPayload(cp('mainnet'), round, [], 'aa', []);
        expect(legacy.split('|').slice(14, 17)).to.deep.equal(['1', 'H4sIbody', '0']);
        expect(pub.archiveHeadPayload(cp('mainnet'), { ...round, body_sha256: digest }, [], 'aa', []))
            .to.equal(legacy.replace('|H4sIbody|', '|' + digest + '|H4sIbody|'));
    });

    it('inserts the v3 bundle digest before the body only when present', function(){
        const pub = publisher('mainnet');
        const round = { wrapperSectionIndex: 0, batchSeq: 7, count: 0, crc: '12345678', chunks: ['H4sIbody'] };
        const legacy = pub.buildV3Payload(cp('mainnet'), [cp('mainnet')], round, 'aa', []);
        expect(legacy).to.include('|1|0|7|0|12345678|1|H4sIbody|aa|0');
        expect(pub.buildV3Payload(cp('mainnet'), [cp('mainnet')], { ...round, body_sha256: digest }, 'aa', []))
            .to.equal(legacy.replace('|H4sIbody|', '|' + digest + '|H4sIbody|'));
    });
}

function registerHeadBudgetTest(){
    it('reserves digest bytes using the wrapper snapshot instead of the bundle snapshot', async function(){
        const original = registry.activeAt;
        sinon.stub(registry, 'activeAt').callsFake((key, net, coin, height, time) =>
            key === KEY ? height >= 50 : original(key, net, coin, height, time));
        const pub = publisher('mainnet');
        const group = [{ ...cp('mainnet'), snapshot_block: 40 }, { ...cp('mainnet'), chain: 'LTC', snapshot_block: 60 }];
        const legacy = await foldArchiveSplitter(pub, group, 'mainnet', 7, 0, [], 'aa');
        group[0].snapshot_block = 50;
        const bound = await foldArchiveSplitter(pub, group, 'mainnet', 7, 0, [], 'aa');
        expect(bound.baseBytes - legacy.baseBytes).to.equal(65);
    });
}

describe('archive body digest', function(){
    afterEach(() => sinon.restore());
    registerCanonicalTests();
    registerLeaderDigestTests();
    registerFollowerDigestTests();
    registerPayloadTests();
    registerHeadBudgetTest();
});
