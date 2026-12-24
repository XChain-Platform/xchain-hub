'use strict';

// Copyright © 2025-2026 Dankest, LLC
// SPDX-License-Identifier: AGPL-3.0-or-later

const zlib = require('zlib');
const { expect } = require('chai');
const sinon = require('sinon');
const proxyquire = require('proxyquire').noCallThru();
const StateAnchorPublisher = require('../../../../../../src/anchor/publisher.js');
const quarantineMethods = require('../../../../../../src/anchor/publisher/archive/quarantine.js');
const signMethods = require('../../../../../../src/anchor/publisher/archive/sign.js');
const observedMethods = require('../../../../../../src/anchor/publisher/archive/root/root_observed.js');
const rootStore = require('../../../../../../src/anchor/publisher/archive/root/root_store.js');
const rootRound = require('../../../../../../src/anchor/publisher/archive/root/root_round.js');
const constants = require('../../../../../../src/anchor/publisher/constants.js');
const fixture = require('../../../../../fixtures/anchor_row_root.json');
const { archiveRootCommitment } = require('../../../../../../src/anchor/publisher/archive/root/row_root.js');

const LEADER = '2'.repeat(64);
const ME = '1'.repeat(64);
const BAD_ROW = { kind: 'bridge_transfers', key: 'b'.repeat(64), reason: 'bad signature quorum' };

function bodyOf(count) {
    const body = { v: 1, network: 'regtest', batch_seq: 7, matches: [] };
    for (const [kind, row] of fixture.rows.slice(0, count)) {
        if (!body[kind]) body[kind] = [];
        body[kind].push(row);
    }
    return body;
}

function rootSignMethods(verdict) {
    return proxyquire('../../../../../../src/anchor/publisher/archive/root/root_sign.js', {
        './row_root.js': {
            publisherRowRootGateReady: async () => true,
            archiveRootCommitment
        },
        '../../canonical_forms.js': { rootArchiveCanonical: () => 'root-canonical' },
        '../../../../validators/identity.js': { verify: () => true }
    });
}

function follower(verdict) {
    const sent = [];
    const publisher = Object.assign({}, rootSignMethods(verdict), quarantineMethods, signMethods, {
        network: 'regtest',
        identity: { getPubkeyHex: () => ME, sign: text => 'sig:' + text },
        archiveFollowerPubkeys: async () => [ME, LEADER],
        db: { getStateCheckpointByChainAndNetwork: async () => [{}] },
        ownArchiveWrapper: () => ({ snapshot_block: 5, network: 'regtest' }),
        verifyArchiveRows: async () => verdict,
        getNextBatchSeq: async () => 7,
        recordObservedArchiveLeader: () => {},
        recordObservedArchiveContent: () => {},
        recordObservedRootArchiveKey: () => {},
        claimArchiveWrapperSlot: async () => true,
        storeSignedRootArchive: async () => {},
        peerManager: { broadcast: (type, value) => sent.push({ type, value }) }
    });
    return { publisher, sent };
}

function signRequest(count) {
    const body = bodyOf(count);
    const commitment = archiveRootCommitment(body);
    return { data: {
        network: 'regtest', snapshot_block: 5,
        checkpoint: { chain: 'BTC', network: 'regtest', block_index: 5, checkpoint_seq: 1, snapshot_block: 5 },
        batch_seq: 7, row_count: commitment.rowCount, match_count: commitment.matchCount,
        row_root: commitment.rowRoot,
        archive_b64: zlib.gzipSync(JSON.stringify(body)).toString('base64url'),
        sig_pubkey: LEADER, sig: 'leader-signature'
    } };
}

describe('row-root follower refusal', function () {
    it('answers a refused row with a signed refusal on the root reply type and withholds its signature', async function () {
        const state = follower({ ok: false, refused: [BAD_ROW] });
        await state.publisher.handleRootSignReq(signRequest(3));
        expect(state.sent).to.have.length(1);
        const message = state.sent[0];
        expect(message.type).to.equal(constants.XANCROOT_SIGN);
        expect(message.value.sig).to.equal('');
        expect(message.value.refused_rows).to.deep.equal([BAD_ROW]);
        expect(message.value.row_root).to.equal(fixture.roots[3]);
        expect(message.value.refusal_sig).to.equal('sig:' + quarantineMethods.archiveRowRefusalCanonical(
            7, [BAD_ROW], fixture.roots[3]));
    });

    it('stays silent on a deferral that names no row', async function () {
        const state = follower({ ok: false, refused: [] });
        await state.publisher.handleRootSignReq(signRequest(3));
        expect(state.sent).to.deep.equal([]);
    });

    it('binds the refusal to the row root so another batch cannot reuse it', function () {
        const first = quarantineMethods.archiveRowRefusalCanonical(7, [BAD_ROW], fixture.roots[3]);
        const second = quarantineMethods.archiveRowRefusalCanonical(7, [BAD_ROW], fixture.roots[5]);
        expect(first).not.to.equal(second);
        expect(first).not.to.equal(quarantineMethods.archiveRowRefusalCanonical(7, [BAD_ROW]));
    });
});

function leaderRound(validators) {
    const round = {
        form: 2, batchSeq: 7, rowRoot: fixture.roots[3], cp: { network: 'regtest' },
        weighted: false, quorum: 2, validators: validators.map(pubkey => ({ pubkey })),
        signatures: new Map(), archiveBody: { bridge_transfers: [{ transfer_id: BAD_ROW.key }] },
        rowRefusals: new Map(), done: false, timer: null
    };
    round.result = new Promise(resolve => { round.resolve = resolve; });
    return round;
}

function leaderPublisher(round) {
    const handlers = proxyquire('../../../../../../src/anchor/publisher/archive/root/root_sign.js', {
        './row_root.js': { publisherRowRootGateReady: async () => true, archiveRootCommitment },
        '../../canonical_forms.js': { rootArchiveCanonical: () => 'root-canonical' },
        '../../../../validators/identity.js': { verify: () => true }
    });
    return Object.assign({}, handlers, quarantineMethods, signMethods, {
        _foldArchiveRound: round, _leaderRetryDue: false,
        quarantineArchiveRows: sinon.stub().resolves(1),
        finishFoldArchiveRound: StateAnchorPublisher.prototype.finishFoldArchiveRound
    });
}

function refusal(pubkey) {
    return { data: { batch_seq: 7, row_root: fixture.roots[3], sig_pubkey: pubkey, sig: '',
        refused_rows: [BAD_ROW], refusal_sig: 'any' } };
}

describe('row-root observation by a hub outside the signing set', function () {
    it('records the leader and root key without storing or signing', async function () {
        const observed = [];
        const state = follower({ ok: true, refused: [] });
        Object.assign(state.publisher, {
            archiveFollowerPubkeys: async () => [LEADER, '3'.repeat(64)],
            recordObservedArchiveLeader: () => observed.push('leader'),
            recordObservedRootArchiveKey: () => observed.push('root'),
            recordObservedArchiveContent: () => observed.push('content'),
            storeSignedRootArchive: async () => observed.push('stored')
        });
        await state.publisher.handleRootSignReq(signRequest(3));
        expect(observed).to.deep.equal(['leader', 'root']);
        expect(state.sent).to.deep.equal([]);
    });
});

describe('row-root leader refusal', function () {
    it('quarantines the row and settles the round once refusals make quorum unreachable', async function () {
        const round = leaderRound(['a', 'b', 'c']);
        const leader = leaderPublisher(round);
        await leader.handleRootSign(refusal('a'));
        expect(leader.quarantineArchiveRows.called).to.equal(false);
        expect(round.done).to.equal(false);
        await leader.handleRootSign(refusal('b'));
        expect(leader.quarantineArchiveRows.calledOnce).to.equal(true);
        expect(leader.quarantineArchiveRows.firstCall.args[0]).to.equal('regtest');
        expect(round.done).to.equal(true);
        expect(await round.result).to.equal(null);
        expect(leader._foldArchiveRound).to.equal(null);
        expect(leader._leaderRetryDue).to.equal(true);
    });

    it('ignores a refusal that names another batch root', async function () {
        const round = leaderRound(['a', 'b', 'c']);
        const leader = leaderPublisher(round);
        const other = refusal('a');
        other.data.row_root = fixture.roots[5];
        await leader.handleRootSign(other);
        await leader.handleRootSign(Object.assign(refusal('b'), { data: { ...other.data, sig_pubkey: 'b' } }));
        expect(leader.quarantineArchiveRows.called).to.equal(false);
        expect(round.done).to.equal(false);
    });
});

function stubbedRootPublisher(verdicts) {
    const state = { proposed: [], builds: 0 };
    const rows = { matches: [{ match_id: 'm1' }], calls: [], rewards: [], bridges: [], policies: [],
        lists: [], checkpoints: [], prices: [], tombstones: [] };
    const build = async () => {
        state.builds++;
        const body = { v: 1, network: 'regtest', batch_seq: 7, matches: rows.matches };
        if (rows.bad) body.bridge_transfers = [{ transfer_id: BAD_ROW.key }];
        return { json: JSON.stringify(body), count: rows.matches.length };
    };
    const publisher = Object.assign({}, rootRound, quarantineMethods, {
        network: 'regtest', identity: { getPubkeyHex: () => ME, sign: () => 'sig' },
        db: { setAnchorRowQuarantine: async () => {}, doQuery: async () => {}, pool: {} },
        refreshOwnArchiveSeqFloor: async () => {}, gatherArchiveRows: async () => rows,
        orderedBundleSections: group => group, cpFromRow: row => row, getLiveArchiveIntent: async () => null,
        archiveRoundIntentHeld: () => false, getNextBatchSeq: async () => 7,
        ownArchiveSeqFloorUnknown: () => false, foldSeqSpentByOwnAddress: () => false,
        resolveArchiveRewardSources: async () => [], archiveEmptyAfterResolution: () => false,
        buildArchive: build, trimTrailingArchiveRows: () => false,
        archiveSigningSet: async () => [{ pubkey: ME, amount: '1' }, { pubkey: LEADER, amount: '1' }],
        archiveSigningSetUnresolved: () => false, claimArchiveWrapperSlot: async () => true,
        archiveWire: () => ({ b64: 'wire' }),
        verifyArchiveRows: async () => verdicts.shift(),
        removeRefusedArchiveRows: (found, refused) => {
            found.bad = false;
            found.refusedSeen = refused;
        },
        storeProposedRootArchive: async value => state.proposed.push(value)
    });
    return { publisher, state, rows };
}

describe('row-root leader self-verification', function () {
    it('quarantines a failing row before proposing and proposes the remaining rows', async function () {
        const { publisher, state, rows } = stubbedRootPublisher([
            { ok: false, refused: [BAD_ROW] }, { ok: true, refused: [] }]);
        rows.bad = true;
        const quarantined = sinon.stub(publisher, 'quarantineArchiveRows').resolves(1);
        const section = await publisher.collectRootArchive([{
            chain: 'BTC', network: 'regtest', block_index: 5, checkpoint_seq: 1, snapshot_block: 5,
            block_hash: 'a'.repeat(64), ledger_hash: 'a'.repeat(64), actions_hash: 'a'.repeat(64),
            contract_hash: 'a'.repeat(64), state_root: 'a'.repeat(64), state_root_version: 1,
            block_merkle_root: 'a'.repeat(64), block_merkle_version: 1
        }], 'regtest');
        expect(quarantined.calledOnceWith('regtest', [BAD_ROW])).to.equal(true);
        expect(state.builds).to.equal(2);
        expect(section.rowCount).to.equal(1);
        expect(state.proposed).to.have.length(1);
        expect(state.proposed[0].rowCount).to.equal(1);
    });
});

describe('row-root leader row cap', function () {
    it('trims trailing eligible rows until the body fits the one row cap', async function () {
        const { publisher, rows } = stubbedRootPublisher([{ ok: true, refused: [] }]);
        rows.bridges = Array.from({ length: constants.ANCHOR_ROOT_MAX_ROWS + 5 }, (_, index) => ({
            transfer_id: 't' + index
        }));
        publisher.buildArchive = async () => ({
            json: JSON.stringify({ v: 1, network: 'regtest', batch_seq: 7, matches: rows.matches,
                bridge_transfers: rows.bridges }),
            count: rows.matches.length
        });
        publisher.trimTrailingArchiveRows = StateAnchorPublisher.prototype.trimTrailingArchiveRows;
        publisher.trimTrailingPriceRounds = StateAnchorPublisher.prototype.trimTrailingPriceRounds;
        const section = await publisher.collectRootArchive([{
            chain: 'BTC', network: 'regtest', block_index: 5, checkpoint_seq: 1, snapshot_block: 5,
            block_hash: 'a'.repeat(64), ledger_hash: 'a'.repeat(64), actions_hash: 'a'.repeat(64),
            contract_hash: 'a'.repeat(64), state_root: 'a'.repeat(64), state_root_version: 1,
            block_merkle_root: 'a'.repeat(64), block_merkle_version: 1
        }], 'regtest');
        expect(section.rowCount).to.be.at.most(constants.ANCHOR_ROOT_MAX_ROWS);
        expect(rows.bridges.length).to.be.below(constants.ANCHOR_ROOT_MAX_ROWS + 5);
        expect(rows.cappedOrTrimmed).to.equal(true);
    });
});

describe('row-root store lifecycle', function () {
    function lifecycle() {
        const round = {
            form: 2, cp: { network: 'regtest' }, rowRoot: fixture.roots[3], rowCount: 3, matchCount: 2,
            batchSeq: 7, canonical: 'c', validators: [], signatures: [], rowCountAtArm: 3,
            bodyJson: JSON.stringify(bodyOf(3)), archive_b64: 'x', signers: []
        };
        const abandoned = sinon.stub().resolves();
        const stored = [];
        const publisher = Object.assign({}, rootRound, signMethods, {
            identity: { getPubkeyHex: () => ME, sign: () => 'sig' },
            db: { updateAnchorRootBatchAbandoned: abandoned },
            peerManager: { broadcast: () => {} },
            archiveFoldSubdeadlineMs: 60000, roundTimeoutMs: 60000,
            quorumVerified: () => false,
            storeSignedRootArchive: async value => stored.push(value),
            finishFoldArchiveRound: StateAnchorPublisher.prototype.finishFoldArchiveRound
        });
        publisher.armRootArchiveRound(round, { network: 'regtest', snapshot_block: 5 });
        return { publisher, round, abandoned, stored };
    }

    it('retains the proposed body when the round ends without quorum', async function () {
        const { publisher, round, abandoned } = lifecycle();
        publisher.finishFoldArchiveRound(round, null);
        await round.result;
        await new Promise(resolve => setImmediate(resolve));
        expect(abandoned.called).to.equal(false);
    });

    it('keeps the body as signed when the round reaches quorum', async function () {
        const { publisher, round, abandoned, stored } = lifecycle();
        publisher.finishFoldArchiveRound(round, round);
        await round.result;
        await new Promise(resolve => setImmediate(resolve));
        expect(abandoned.called).to.equal(false);
        expect(stored).to.have.length(1);
        expect(stored[0]).to.include({ rowRoot: fixture.roots[3], rowCount: 3 });
    });
});

describe('row-root observed head and peer fetch', function () {
    function observer(held) {
        const publisher = Object.assign({}, observedMethods, rootStore, {
            db: {
                getAnchorRootBatch: sinon.stub().resolves(held),
                updateAnchorRootBatchAnchored: sinon.stub().resolves()
            },
            verifyRootArchiveOnChain: sinon.stub().resolves('verified'),
            peerManager: { broadcast: sinon.stub(), sendToPeer: sinon.stub() }
        });
        publisher.recordObservedRootArchiveKey(7, LEADER, {
            cp: { chain: 'BTC', network: 'regtest', block_index: 5, checkpoint_seq: 1 },
            rowRoot: fixture.roots[3], rowCount: 3, matchCount: 2
        });
        return publisher;
    }
    const finalized = { batch_seq: 7, txid: 'c'.repeat(64) };

    it('marks a held body anchored once its head is confirmed', async function () {
        const publisher = observer([{ status: 'signed' }]);
        await publisher.settleObservedRootArchive(finalized, LEADER);
        expect(publisher.db.updateAnchorRootBatchAnchored.calledOnceWith(
            'regtest', fixture.roots[3], 'c'.repeat(64), null)).to.equal(true);
        expect(publisher.peerManager.broadcast.called).to.equal(false);
    });

    it('asks peers for a body this hub never held, with the signed counts', async function () {
        const publisher = observer([]);
        await publisher.settleObservedRootArchive(finalized, LEADER);
        expect(publisher.peerManager.broadcast.calledOnceWithExactly(constants.XANCROWS_REQ,
            { network: 'regtest', row_root: fixture.roots[3], cursor: 0 })).to.equal(true);
        const pending = [...publisher.anchorRootRowRequests.values()][0];
        expect(pending).to.include({ rowCount: 3, matchCount: 2, anchorTxid: 'c'.repeat(64) });
    });

    it('does nothing for a head that was never observed in root form', async function () {
        const publisher = observer([]);
        expect(await publisher.settleObservedRootArchive({ batch_seq: 99, txid: 'c'.repeat(64) }, LEADER))
            .to.equal(false);
        expect(publisher.db.getAnchorRootBatch.called).to.equal(false);
    });
});

describe('row-root message routing', function () {
    it('routes the peer fetch pair to the store handlers by the exported constants', function () {
        const handled = [];
        const publisher = Object.create(StateAnchorPublisher.prototype);
        publisher.handleRowsReq = async envelope => handled.push(['req', envelope.type]);
        publisher.handleRows = async envelope => handled.push(['rows', envelope.type]);
        publisher.handleRootSign = async envelope => handled.push(['sign', envelope.type]);
        publisher.handleRootSignReq = async envelope => handled.push(['signreq', envelope.type]);
        for (const type of [constants.XANCROWS_REQ, constants.XANCROWS, constants.XANCROOT_SIGN,
            constants.XANCROOT_SIGN_REQ]) publisher.handleMessage({ type, data: {} });
        expect(handled.map(entry => entry[0]).sort()).to.deep.equal(['req', 'rows', 'sign', 'signreq']);
        expect(StateAnchorPublisher.XANCROWS_REQ).to.equal('XANCROWS_REQ');
        expect(StateAnchorPublisher.XANCROWS).to.equal('XANCROWS');
        expect(StateAnchorPublisher.prototype.handleRowsReq).to.equal(rootStore.handleRowsReq);
    });
});
