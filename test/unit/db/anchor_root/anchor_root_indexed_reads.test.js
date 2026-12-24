'use strict';

const fs = require('fs');
const path = require('path');
const { expect } = require('chai');
const sinon = require('sinon');
const anchorDb = require('../../../../src/db/anchor.js');
const rootDb = require('../../../../src/db/anchor_root.js');
const rootObserved = require('../../../../src/anchor/publisher/archive/root/root_observed.js');
const { declaredIndex } = require('../../../helpers/fresh_schema_model.js');
const { archiveRootIndexerStub } = require('../../../helpers/archive_root_indexer_stub.js');

const ROOT = '5ad0afba3d53524a6bfd6f18afae4be6979198c8c14dd6898f1ebd9ba1f32097';

describe('anchor root indexed reads', function () {
    it('declares the composite indexes used by recovery, replay, and heartbeats', function () {
        expect(declaredIndex('state_checkpoints', 'idx_sc_network_anchor').columns)
            .to.deep.equal(['network', 'anchor_txid', 'chain', 'checkpoint_seq']);
        expect(declaredIndex('state_checkpoints', 'idx_sc_network_created').columns)
            .to.deep.equal(['network', 'created_at', 'id']);
        expect(declaredIndex('anchor_root_batches', 'idx_anchor_root_status_id').columns)
            .to.deep.equal(['network', 'status', 'id']);
        expect(declaredIndex('anchor_root_batches', 'idx_anchor_root_author_status_seq').columns)
            .to.deep.equal(['network', 'author', 'status', 'batch_seq', 'id']);
        expect(declaredIndex('anchor_root_batches', 'idx_anchor_root_settled').columns)
            .to.deep.equal(['network', 'status', 'author', 'batch_seq']);
        expect(declaredIndex('anchor_published_checkpoints', 'idx_apc_network_sent').columns)
            .to.deep.equal(['network', 'sent_at', 'txid']);
    });

    it('ships the read indexes as online MariaDB alters', function () {
        const sql = fs.readFileSync(path.join(__dirname, '../../../../src/sql/migrations',
            '2026-12-23-anchor-root-read-indexes.sql'), 'utf8');
        expect(sql.match(/ALGORITHM=INPLACE, LOCK=NONE/g)).to.have.lengthOf(3);
        for(const name of ['idx_sc_network_anchor', 'idx_sc_network_created',
            'idx_anchor_root_status_id', 'idx_anchor_root_author_status_seq',
            'idx_anchor_root_settled', 'idx_apc_network_sent'])
            expect(sql).to.include('ADD INDEX IF NOT EXISTS ' + name);
    });

    it('scopes replay and heartbeat reads to one network', async function () {
        const calls = [];
        const db = { doQuery: async (sql, args) => { calls.push({ sql, args }); return []; } };
        await rootDb.findAnchorRootBatchesAnchoredByAuthorAfter.call(
            db, 'mainnet', 'a'.repeat(64), 18, 32);
        await rootDb.findAnchorRootSettledSeqs.call(db, 'mainnet');
        await rootDb.findSignedAnchorRootBatches.call(db, 'mainnet', 4, 0);
        await anchorDb.findAnchorWrapperCheckpointsByTxids.call(db, 'mainnet', ['b'.repeat(64)]);
        await anchorDb.findLatestOwnAnchorBundleSections.call(db, 'mainnet');
        expect(calls).to.have.lengthOf(5);
        for(const call of calls) {
            expect(call.sql).to.match(/network = \?/);
            expect(call.args[0]).to.equal('mainnet');
        }
        expect(calls[3].sql).to.include('FORCE INDEX (idx_sc_network_anchor)');
        expect(calls[3].sql).to.include('ORDER BY anchor_txid ASC, chain ASC');
    });
});

describe('anchor root indexed reads', function () {
    for(const candidateCount of [2, 256]) {
        it('uses one checkpoint query and one indexer call per pass with ' + candidateCount + ' candidates',
            async function () {
                const candidates = Array.from({ length: candidateCount }, (_, index) => ({
                    id: candidateCount - index, chain: 'BTC', network: 'mainnet',
                    block_index: 981300 - index, checkpoint_seq: 981306 - index
                }));
                const candidateRead = sinon.spy(async (_network, _createdAt, offset) =>
                    candidates.slice(offset, offset + 1));
                const indexerCall = archiveRootIndexerStub(() => ({ exists: false }));
                const batch = {
                    id: 1, network: 'mainnet', row_root: ROOT, author: 'a'.repeat(64),
                    batch_seq: 18, row_count: 6873, match_count: 0, status: 'signed',
                    created_at: '2026-12-23 03:30:00'
                };
                const ctx = Object.assign({
                    network: 'mainnet', dogeConfirmations: 2,
                    indexers: { DOGE: { url: 'indexer' } }, indexerCall,
                    db: {
                        findSignedAnchorRootBatches: async () => [batch],
                        findAnchorRootCheckpointCandidates: candidateRead
                    }
                }, rootObserved);
                expect(await ctx.settleSignedRootArchives()).to.equal(0);
                expect(candidateRead.callCount).to.equal(1);
                expect(indexerCall.calls).to.have.lengthOf(1);
                expect(candidateRead.firstCall.args[2]).to.equal(0);
            });
    }
});
