'use strict';

// Copyright © 2025-2026 Dankest, LLC
// Based on XChain Platform by Dankest, LLC - https://dankest.llc
//
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// This file is part of XChain Platform. Licensed under the GNU Affero
// General Public License v3.0 or later; see LICENSE.md. A commercial
// license (without AGPL source-disclosure terms) is available -
// contact legal@dankest.llc.

const { expect }            = require('chai');
const sinon                 = require('sinon');
const StateCheckpointEngine = require('../../../../../src/anchor/checkpoint_engine.js');
const snapWrite             = require('../../../../../src/lib/capability_snapshot_write.js');
const statsMethods          = require('../../../../../src/anchor/checkpoint_engine/stats.js');

function checkpoint(network, snapshotBlock){
    return {
        chain: 'BTC', network, block_index: snapshotBlock - 6,
        block_hash: 'c0'.repeat(32), ledger_hash: 'a1'.repeat(32),
        actions_hash: 'b2'.repeat(32), contract_hash: 'c3'.repeat(32),
        checkpoint_seq: snapshotBlock, snapshot_block: snapshotBlock,
        state_root: 'd4'.repeat(32), state_root_version: 1,
        block_merkle_root: 'e5'.repeat(32), block_merkle_version: 1
    };
}

function engineFor(network){
    const db = { createStateCheckpoint: sinon.stub().resolves({ affectedRows: 1 }) };
    const engine = new StateCheckpointEngine({
        db, network,
        p2pConfig: { CHECKPOINT_ENABLED: 'false' },
        getPeerManager: () => null,
        getIdentity: () => null
    });
    sinon.stub(engine, 'seatedCheckpointAtSeq').resolves(null);
    sinon.stub(engine, 'broadcastRowOrResync').resolves();
    return { db, engine };
}

async function acceptWithArchiveOutcome(outcome, error){
    const node = engineFor('regtest');
    sinon.stub(node.engine, 'persistCapabilitySnapshot').callsFake(async capability => {
        if(capability === 'archive_publish'){
            if(error) throw error;
            return outcome;
        }
        return 'written';
    });
    await node.engine.acceptFinalized(checkpoint('regtest', 480), [], 1, false);
    return node;
}

function registerWriterOutcomeTests(){
    it('returns truncated without writing a truncated validator set', async function () {
        const node = engineFor('regtest');
        const validators = [];
        validators.truncated = true;
        sinon.stub(node.engine, 'resolveCapabilityValidators').resolves(validators);
        const write = sinon.stub(snapWrite, 'writeCapabilitySnapshotRows').resolves([]);

        expect(await node.engine.persistCapabilitySnapshot('archive_publish', 480)).to.equal('truncated');
        expect(write.called).to.equal(false);
    });

    it('returns empty for no rows and written for populated rows', async function () {
        const node = engineFor('regtest');
        sinon.stub(node.engine, 'resolveCapabilityValidators').resolves([]);
        const write = sinon.stub(snapWrite, 'writeCapabilitySnapshotRows');
        write.onFirstCall().resolves([]);
        write.onSecondCall().resolves([{ signing_pubkey: 'aa', source: '' }]);

        expect(await node.engine.persistCapabilitySnapshot('archive_publish', 480)).to.equal('empty');
        expect(await node.engine.persistCapabilitySnapshot('archive_publish', 481)).to.equal('written');
    });
}

function registerAcceptOutcomeTests(){
    for(const outcome of ['truncated', 'empty']){
        it('meters a non-written archive outcome while preserving the checkpoint: ' + outcome, async function () {
            const node = await acceptWithArchiveOutcome(outcome);
            const out = await node.engine.getStats();

            expect(node.db.createStateCheckpoint.calledOnce).to.equal(true);
            expect(out.archive_publish_persist_failures[outcome]).to.equal(1);
            expect(out.archive_publish_persist_failure_total).to.equal(1);
            expect(node.engine._lastArchivePublishPersistBlock).to.equal(480);
        });
    }

    it('meters a thrown archive persist error while preserving the checkpoint', async function () {
        const node = await acceptWithArchiveOutcome(null, new Error('db down'));
        const out = await node.engine.getStats();

        expect(node.db.createStateCheckpoint.calledOnce).to.equal(true);
        expect(out.archive_publish_persist_failures.error).to.equal(1);
        expect(out.archive_publish_persist_failure_total).to.equal(1);
        expect(node.engine._lastArchivePublishPersistBlock).to.equal(480);
    });
}

function registerMeterBoundaryTests(){
    it('does not meter oracle_publish outcomes or checkpoints below the archive gate', async function () {
        const above = engineFor('regtest');
        sinon.stub(above.engine, 'persistCapabilitySnapshot').callsFake(async capability =>
            capability === 'oracle_publish' ? 'empty' : 'written');
        await above.engine.acceptFinalized(checkpoint('regtest', 480), [], 1, false);

        const below = engineFor('testnet');
        sinon.stub(below.engine, 'persistCapabilitySnapshot').resolves('truncated');
        await below.engine.acceptFinalized(checkpoint('testnet', 158556), [], 1, false);

        expect((await above.engine.getStats()).archive_publish_persist_failure_total).to.equal(0);
        expect((await below.engine.getStats()).archive_publish_persist_failure_total).to.equal(0);
        expect(below.engine.persistCapabilitySnapshot.calledOnceWithExactly('oracle_publish', 158556)).to.equal(true);
    });

    it('reports zero failures from options and tolerates an older bare engine', async function () {
        const node = engineFor('regtest');
        const initialized = await node.engine.getStats();
        const bare = Object.assign({ db: {}, network: 'regtest' }, statsMethods);
        const out = await bare.getStats();

        expect(initialized.archive_publish_persist_failures).to.deep.equal({
            truncated: 0, empty: 0, error: 0
        });
        expect(initialized.archive_publish_persist_failures)
            .to.not.equal(node.engine._archivePublishPersistFailures);
        expect(initialized.archive_publish_persist_failure_total).to.equal(0);
        expect(out.archive_publish_persist_failures).to.deep.equal({});
        expect(out.archive_publish_persist_failure_total).to.equal(0);
    });
}

describe('StateCheckpointEngine archive_publish persist outcomes', function () {
    afterEach(function () { sinon.restore(); });
    registerWriterOutcomeTests();
    registerAcceptOutcomeTests();
    registerMeterBoundaryTests();
});
