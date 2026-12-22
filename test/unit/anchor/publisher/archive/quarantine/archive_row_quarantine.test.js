'use strict';

const { expect } = require('chai');
const sinon = require('sinon');
const verifyMethods = require('../../../../../../src/anchor/publisher/archive/verify.js');
const quarantineMethods = require('../../../../../../src/anchor/publisher/archive/quarantine.js');
const signMethods = require('../../../../../../src/anchor/publisher/archive/sign.js');
const Publisher = require('../../../../../../src/anchor/publisher.js');

const ID_A = 'a'.repeat(64);
const ID_B = 'b'.repeat(64);

function archive(){
    return {
        network: 'testnet',
        matches: [{ match_id: ID_A }],
        calls: [], rewards: [], bridge_transfers: [{ transfer_id: ID_B, snapshot_block: 77 }],
        policy_snapshots: [], list_snapshots: [], state_checkpoints: [], price_snapshots: [],
        price_tombstones: [], capability_snapshots: []
    };
}

describe('archive row quarantine', function () {
    it('collects a bad bridge reason without stopping verification of good rows', async function () {
        const checked = [];
        const pub = {
            ...quarantineMethods,
            verifyArchivedMatch: async row => { checked.push(row.match_id); return true; },
            verifyArchivedBridgeTransfer: async function (row) {
                checked.push(row.transfer_id);
                this._archiveVerificationReason =
                    'bridge transfer fails signature quorum against the cross_chain set at block ' + row.snapshot_block;
                return false;
            },
            verifyArchivedPriceSnapshots: async () => true,
            archivedSnapshotGroups: () => new Map(),
            seedRequiredSnapshotGroups: () => true,
            verifyArchivedSnapshotGroups: async () => true
        };
        const verdict = await verifyMethods.verifyArchiveRows.call(pub, archive(), 80, 'testnet');
        expect(checked).to.deep.equal([ID_A, ID_B]);
        expect(verdict.ok).to.equal(false);
        expect(verdict.refused).to.deep.include({
            kind: 'bridge_transfers', key: ID_B,
            row: archive().bridge_transfers[0],
            reason: 'bridge transfer fails signature quorum against the cross_chain set at block 77'
        });
    });

    it('removes only quarantined cargo so good rows remain in the same selection', function () {
        const rows = { matches: [{ match_id: ID_A }], bridges: [{ transfer_id: ID_B }], calls: [],
            rewards: [], policies: [], lists: [], checkpoints: [], prices: [], tombstones: [] };
        quarantineMethods.removeRefusedArchiveRows.call({}, rows, [{
            kind: 'bridge_transfers', key: ID_B, reason: 'bad signature quorum'
        }]);
        expect(rows.matches).to.have.length(1);
        expect(rows.bridges).to.deep.equal([]);
    });

    it('persists the hash of the refused row rather than an empty placeholder', async function () {
        const row = { transfer_id: ID_B, snapshot_block: 77 };
        const setAnchorRowQuarantine = sinon.stub().resolves();
        await quarantineMethods.quarantineArchiveRows.call({
            db: { setAnchorRowQuarantine }, _archiveQuarantineCount: 0
        }, 'testnet', [{ kind: 'bridge_transfers', key: ID_B, row, reason: 'bad signature quorum' }]);
        expect(setAnchorRowQuarantine.firstCall.args).to.deep.equal([
            'testnet', 'bridge_transfers', ID_B, quarantineMethods.archiveRowHash(row), 'bad signature quorum'
        ]);
    });

});

// One suite title across three blocks keeps each block inside the function-length limit.
describe('archive row quarantine', function () {
    it('publishes good rows in the cycle that self-verification quarantines a bad row', async function () {
        const db = { pool: {}, doQuery: sinon.stub().resolves([]), setAnchorRowQuarantine: sinon.stub().resolves() };
        const pub = new Publisher({ db, network: 'testnet', p2pConfig: {} });
        const me = 'c'.repeat(64);
        const cp = { chain: 'BTC', network: 'testnet', block_index: 70, block_hash: ID_A,
            ledger_hash: ID_A, actions_hash: ID_A, contract_hash: ID_A,
            checkpoint_seq: 7, snapshot_block: 80 };
        const rows = { matches: [], calls: [], rewards: [], bridges: [
            { transfer_id: ID_A, status: 'finalized' }, { transfer_id: ID_B, status: 'finalized' }
        ], policies: [], lists: [], checkpoints: [], prices: [], tombstones: [] };
        let checks = 0;
        const published = [];
        Object.assign(pub, {
            identity: { getPubkeyHex: () => me, sign: value => value },
            archiveElectionPubkeys: async () => [me],
            gatherUnpublishedArchiveRows: async () => rows,
            latestArchiveWrapperRows: async () => [cp],
            getLiveArchiveIntent: async () => null,
            getNextBatchSeq: async () => 9,
            leaderBatchSeqAboveOwn: async value => value,
            ownArchiveSeqFloorUnknown: () => false,
            resolveArchiveRewardSources: async () => [],
            buildSizedArchive: async () => ({ json: JSON.stringify({
                network: 'testnet', matches: [], calls: [], rewards: [],
                bridge_transfers: rows.bridges, policy_snapshots: [], list_snapshots: [],
                state_checkpoints: [], price_snapshots: [], price_tombstones: [], capability_snapshots: []
            }), count: rows.bridges.length }),
            verifyArchiveRows: async () => ++checks === 1 ? { ok: false, refused: [{
                kind: 'bridge_transfers', key: ID_B, row: rows.bridges[1], reason: 'bad signature quorum'
            }] } : { ok: true, refused: [] },
            quarantineArchiveRows: sinon.stub().resolves(1),
            archiveRankLocked: () => false,
            archiveSigningSet: async () => [{ pubkey: me, amount: '1', source: '' }],
            claimArchiveWrapperSlot: async () => true,
            publishArchive: async round => { published.push(round.archiveBody.bridge_transfers); return 'published'; }
        });
        expect(await pub.startArchiveRound({}, 80, false)).to.equal('published');
        expect(published).to.deep.equal([[{ transfer_id: ID_A, status: 'finalized' }]]);
        expect(checks).to.equal(2);
    });

});

// One suite title across three blocks keeps each block inside the function-length limit.
describe('archive row quarantine', function () {
    it('releases a due row after successful re-verification', async function () {
        const db = {
            pool: {}, doQuery() {},
            findAnchorRowQuarantineDue: sinon.stub().resolves([{
                network: 'testnet', kind: 'bridge_transfers', row_key: ID_B
            }]),
            releaseAnchorRowQuarantine: sinon.stub().resolves()
        };
        const pub = { db, _archiveQuarantineCount: 1, _archiveQuarantineCheckedAt: 0 };
        const released = await quarantineMethods.reverifyArchiveQuarantine.call(pub, 'testnet', async () => true);
        expect(released).to.equal(1);
        expect(db.releaseAnchorRowQuarantine.calledOnceWith('testnet', 'bridge_transfers', ID_B)).to.equal(true);
        expect(pub._archiveQuarantineCount).to.equal(0);
    });

    it('quarantines only when signed row refusals make quorum unreachable', async function () {
        const quarantined = sinon.stub().resolves();
        const pub = {
            archiveRowKey: quarantineMethods.archiveRowKey,
            quarantineArchiveRows: quarantined,
            _archiveRound: null,
            _leaderRetryDue: false
        };
        const round = {
            batchSeq: 9, cp: { network: 'testnet' }, weighted: false, quorum: 2,
            validators: ['a', 'b', 'c'].map(pubkey => ({ pubkey })), signatures: new Map(),
            archiveBody: { bridge_transfers: [{ transfer_id: ID_B }] }, rowRefusals: new Map(),
            done: false, timer: null
        };
        const refused = [{ kind: 'bridge_transfers', key: ID_B, reason: 'bad signature quorum' }];
        await signMethods.recordArchiveRowRefusal.call(pub, round, 'a', refused);
        expect(quarantined.called).to.equal(false);
        await signMethods.recordArchiveRowRefusal.call(pub, round, 'b', refused);
        expect(quarantined.calledOnce).to.equal(true);
        expect(round.done).to.equal(true);
        expect(pub._leaderRetryDue).to.equal(true);
    });
});
