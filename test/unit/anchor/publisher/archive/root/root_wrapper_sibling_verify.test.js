'use strict';

// Copyright © 2025-2026 Dankest, LLC
// SPDX-License-Identifier: AGPL-3.0-or-later

// Drives one row-root round end to end with real keys: the leader path builds and signs the
// wrapper, the follower path co-signs it from its own checkpoint row, and the sibling
// indexer, sync and SDK verifiers rebuild the canonical from the anchored section and must
// accept both signatures.

const crypto = require('crypto');
const { expect } = require('chai');
const proxyquire = require('proxyquire').noCallThru();
const ValidatorIdentity = require('../../../../../../src/validators/identity.js');
const StateAnchorPublisher = require('../../../../../../src/anchor/publisher.js');
const rootRound = require('../../../../../../src/anchor/publisher/archive/root/root_round.js');
const rootStore = require('../../../../../../src/anchor/publisher/archive/root/root_store.js');
const quarantineMethods = require('../../../../../../src/anchor/publisher/archive/quarantine.js');
const archiveRowMethods = require('../../../../../../src/anchor/publisher/archive/rows.js');
const archiveSignMethods = require('../../../../../../src/anchor/publisher/archive/sign.js');
const { archiveRootCommitment } = require('../../../../../../src/anchor/publisher/archive/root/row_root.js');
const { XANCROOT_SIGN, XANCROOT_SIGN_REQ, XANCROWS_REQ, XANCROWS } =
    require('../../../../../../src/anchor/publisher/constants.js');

const { siblingCheckout, skipOrFail } = require('../../../../../helpers/sibling_checkout.js');

// Load each sibling verifier only in the monorepo layout; a single-repo checkout lacks them.
const IDX_ANCHOR = '../../../../../../../xchain-indexer/src/actions/anchor/index.js';
const SYNC_CHECKPOINT = '../../../../../../../xchain-sync/src/checkpoint.js';
const SDK_CHECKPOINT = '../../../../../../../xchain-sdk/src/checkpoint.js';

function loadSibling(target){
    const verdict = siblingCheckout(__dirname, target);
    let mod = null, err = null;
    if (verdict.usable) try { mod = require(target); } catch (e) { err = e; }
    return { verdict, mod, err };
}
const indexer = loadSibling(IDX_ANCHOR);
const sync = loadSibling(SYNC_CHECKPOINT);
const sdk = loadSibling(SDK_CHECKPOINT);

// Skip without the sibling, but fail in the required-siblings lane (XCHAIN_REQUIRE_SIBLINGS=1).
function requireSibling(ctx, loaded, name){
    if (!skipOrFail(ctx, loaded.verdict, 'the ' + name + ' row-root wrapper verify')) return;
    if (loaded.mod) return;
    if (process.env.XCHAIN_REQUIRE_SIBLINGS === '1')
        throw new Error('XCHAIN_REQUIRE_SIBLINGS=1 but ' + name + ' is unloadable: ' +
            (loaded.err && loaded.err.message));
    ctx.skip();
}

const NETWORK = 'regtest';
// A snapshot block where the checkpoint commitment and equivocation header are both active.
const SNAPSHOT_BLOCK = 41647;
const BATCH_SEQ = 7;

function seedIdentity(label){
    return new ValidatorIdentity(crypto.createHash('sha256').update(label).digest('hex'));
}

function wrapperRow(overrides){
    return Object.assign({
        chain: 'BTC', network: NETWORK, block_index: 100007,
        block_hash: 'a'.repeat(64), ledger_hash: 'b'.repeat(64),
        actions_hash: 'c'.repeat(64), contract_hash: 'd'.repeat(64),
        checkpoint_seq: 7, snapshot_block: SNAPSHOT_BLOCK,
        state_root: 'e'.repeat(64), state_root_version: 1,
        block_merkle_root: 'f'.repeat(64), block_merkle_version: 1,
        supersedes_from: null, rules_digest: null
    }, overrides || {});
}

function archiveRows(){
    return { matches: [{ match_id: 'm1', status: 'settled' }], calls: [], rewards: [], bridges: [],
        policies: [], lists: [], checkpoints: [], prices: [], tombstones: [] };
}

function signingSet(leader, follower){
    // Distinct sources, so the stake-weighted quorum needs both signers.
    return [leader, follower].map((identity, index) => ({
        pubkey: identity.getPubkeyHex(), source: 'source-' + index, amount: '1'
    }));
}

function leaderPublisher(identity, set){
    const sent = [];
    const stored = [];
    const rows = archiveRows();
    const publisher = Object.assign({}, rootRound, rootStore, quarantineMethods, {
        network: NETWORK, identity,
        db: {
            updateAnchorRootBatchAbandoned: async () => {},
            getAnchorRootBatch: async () => stored.length ? [{
                author: identity.getPubkeyHex(), batch_seq: stored[0].batchSeq,
                row_count: stored[0].rowCount, match_count: stored[0].matchCount,
                body_json: stored[0].bodyJson
            }] : []
        },
        peerManager: {
            broadcast: (type, value) => sent.push({ type, value }),
            sendToPeer: (_peer, type, value) => { sent.push({ type, value }); return true; }
        },
        archiveFoldSubdeadlineMs: 60000, roundTimeoutMs: 60000,
        cpFromRow: archiveRowMethods.cpFromRow,
        quorumVerified: archiveRowMethods.quorumVerified,
        finishFoldArchiveRound: StateAnchorPublisher.prototype.finishFoldArchiveRound,
        gatherArchiveRows: async () => rows,
        orderedBundleSections: group => group,
        getLiveArchiveIntent: async () => null, archiveRoundIntentHeld: () => false,
        getNextBatchSeq: async () => BATCH_SEQ,
        ownArchiveSeqFloorUnknown: () => false, foldSeqSpentByOwnAddress: () => false,
        resolveArchiveRewardSources: async () => [], archiveEmptyAfterResolution: () => false,
        buildArchive: async () => ({
            json: JSON.stringify({ v: 1, network: NETWORK, batch_seq: BATCH_SEQ, matches: rows.matches }),
            count: rows.matches.length
        }),
        trimTrailingArchiveRows: () => false,
        archiveSigningSet: async () => set,
        archiveSigningSetUnresolved: () => false,
        claimArchiveWrapperSlot: async () => true,
        archiveWire: json => ({ b64: require('zlib').gzipSync(json).toString('base64url') }),
        verifyArchiveRows: async () => ({ ok: true, refused: [] }),
        storeProposedRootArchive: async value => stored.push(value),
        storeSignedRootArchive: async value => stored.push(value)
    }, rootSignHandlers());
    return { publisher, sent, stored };
}

function rootSignHandlers(){
    return proxyquire('../../../../../../src/anchor/publisher/archive/root/root_sign.js', {
        './row_root.js': { publisherRowRootGateReady: async () => true, archiveRootCommitment }
    });
}

function followerPublisher(identity, set, ownRow){
    const sent = [];
    const publisher = Object.assign({}, rootStore, rootSignHandlers(), {
        network: NETWORK, identity,
        db: { getStateCheckpointByChainAndNetwork: async () => [ownRow] },
        cpFromRow: archiveRowMethods.cpFromRow,
        ownArchiveWrapper: archiveSignMethods.ownArchiveWrapper,
        archiveFollowerPubkeys: async () => set.map(member => member.pubkey),
        verifyArchiveRows: async () => ({ ok: true, refused: [] }),
        getNextBatchSeq: async () => BATCH_SEQ,
        recordObservedArchiveLeader: () => {},
        recordObservedRootArchiveKey: () => {},
        recordObservedArchiveContent: () => {},
        claimArchiveWrapperSlot: async () => true,
        storeSignedRootArchive: async () => {},
        peerManager: {
            broadcast: (type, value) => sent.push({ type, value }),
            sendToPeer: (_peer, type, value) => { sent.push({ type, value }); return true; }
        }
    });
    return { publisher, sent };
}

// Runs the leader build, the request, the follower co-sign and the leader's quorum check.
async function runRound(followerRow){
    const leaderId = seedIdentity('root-wrapper-leader');
    const followerId = seedIdentity('root-wrapper-follower');
    const set = signingSet(leaderId, followerId);
    const leader = leaderPublisher(leaderId, set);
    const follower = followerPublisher(followerId, set, followerRow || wrapperRow());
    const section = await leader.publisher.collectRootArchive([wrapperRow()], NETWORK);
    expect(section, 'leader built a root section').to.be.an('object');
    leader.publisher.armRootArchiveRound(section, { network: NETWORK, snapshot_block: SNAPSHOT_BLOCK });
    const request = leader.sent.find(message => message.type === XANCROOT_SIGN_REQ);
    expect(request, 'leader broadcast a root sign request').to.be.an('object');
    await follower.publisher.handleRootSignReq({ data: request.value });
    while(true){
        const bodyRequest = follower.sent.find(message => message.type === XANCROWS_REQ);
        if(!bodyRequest) break;
        follower.sent.splice(follower.sent.indexOf(bodyRequest), 1);
        await leader.publisher.handleRowsReq({ sender: 'follower', data: bodyRequest.value });
        const page = leader.sent.find(message => message.type === XANCROWS);
        leader.sent.splice(leader.sent.indexOf(page), 1);
        await follower.publisher.handleRows({ sender: 'leader', data: page.value });
    }
    const reply = follower.sent.find(message => message.type === XANCROOT_SIGN);
    if (reply) await leader.publisher.handleRootSign({ data: reply.value });
    const result = section.done ? await section.result : null;
    if (!section.done) leader.publisher.finishFoldArchiveRound(section, null);
    return { section, result, reply, set, leaderId, followerId };
}

// The wrapper section as the anchored bundle carries it: the checkpoint row, roots included.
function indexerSection(section){
    const row = wrapperRow();
    return {
        FORMAT: 0, SECTION_INDEX: section.wrapperSectionIndex, NETWORK: row.network, CHAIN: row.chain,
        BLOCK_INDEX_CHECKPOINTED: String(row.block_index), BLOCK_HASH: row.block_hash,
        LEDGER_HASH: row.ledger_hash, ACTIONS_HASH: row.actions_hash, CONTRACT_HASH: row.contract_hash,
        CHECKPOINT_SEQ: String(row.checkpoint_seq), SNAPSHOT_BLOCK: String(row.snapshot_block),
        STATE_ROOT: row.state_root, STATE_ROOT_VERSION: String(row.state_root_version),
        BLOCK_MERKLE_ROOT: row.block_merkle_root, BLOCK_MERKLE_VERSION: String(row.block_merkle_version),
        FOLD_ARCHIVE: {
            WRAPPER_SECTION_INDEX: String(section.wrapperSectionIndex),
            MATCH_BATCH_SEQ: String(section.batchSeq), ROW_COUNT: String(section.rowCount),
            MATCH_COUNT: String(section.matchCount), ROW_ROOT: section.rowRoot
        }
    };
}

function lightClientCheckpoint(section){
    const row = wrapperRow();
    delete row.supersedes_from;
    delete row.rules_digest;
    return Object.assign(row, {
        fold_archive: {
            match_batch_seq: section.batchSeq, row_count: section.rowCount,
            match_count: section.matchCount, row_root: section.rowRoot
        },
        validator_signatures: section.signatures
    });
}

function lightClientSet(set){
    return set.map(member => ({ pubkey: member.pubkey, source: member.source, weight: member.amount }));
}

describe('row-root wrapper signatures against the sibling verifiers', function () {
    let round;
    before(async function () { round = await runRound(); });

    it('the follower co-signs and the leader reaches quorum', function () {
        expect(round.reply, 'follower co-signed').to.be.an('object');
        expect(round.reply.value.sig).to.match(/^[0-9a-f]{128}$/);
        expect(round.result).to.equal(round.section);
        expect(round.section.signatures).to.have.length(2);
    });

    it('signs the checkpoint canonical with its roots before the root suffix', function () {
        const roots = '|' + ['e'.repeat(64), '1', 'f'.repeat(64), '1'].join('|') + '|XCAROOT1|';
        expect(round.section.canonical).to.include(roots);
    });

    it('the indexer rebuild verifies both wrapper signatures', function () {
        requireSibling(this, indexer, 'xchain-indexer anchor');
        const canonical = indexer.mod.prototype.canonical.call({}, indexerSection(round.section));
        expect(canonical).to.equal(round.section.canonical);
        for (const { pubkey, sig } of round.section.signatures)
            expect(ValidatorIdentity.verify(canonical, sig, pubkey), pubkey).to.equal(true);
    });

    it('the sync verifier accepts the wrapper section', function () {
        requireSibling(this, sync, 'xchain-sync checkpoint');
        const checkpoint = lightClientCheckpoint(round.section);
        expect(sync.mod.canonicalCheckpoint(checkpoint)).to.equal(round.section.canonical);
        for (const { pubkey, sig } of round.section.signatures)
            expect(sync.mod.verifySignature(round.section.canonical, sig, pubkey), pubkey).to.equal(true);
        const verdict = sync.mod.verifyCheckpoint(checkpoint, lightClientSet(round.set));
        expect(verdict).to.include({ valid: true, validSigs: 2 });
    });

    it('the SDK light client accepts the wrapper section', function () {
        requireSibling(this, sdk, 'xchain-sdk checkpoint');
        const checkpoint = lightClientCheckpoint(round.section);
        const verdict = sdk.mod.verifyCheckpoint(checkpoint, lightClientSet(round.set));
        expect(verdict.canonical).to.equal(round.section.canonical);
        expect(verdict).to.include({ valid: true, validSigs: 2 });
    });

    it('a follower whose own row holds other roots does not co-sign', async function () {
        const other = await runRound(wrapperRow({ state_root: '9'.repeat(64) }));
        expect(other.reply).to.equal(undefined);
        expect(other.result).to.equal(null);
    });
});
