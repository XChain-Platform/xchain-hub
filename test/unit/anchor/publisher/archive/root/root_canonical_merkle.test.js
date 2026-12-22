'use strict';

// Copyright © 2025-2026 Dankest, LLC
// SPDX-License-Identifier: AGPL-3.0-or-later

const fs = require('fs');
const path = require('path');
const { expect } = require('chai');
const sinon = require('sinon');
const fixture = require('../../../../../fixtures/anchor_row_root.json');
const rootStore = require('../../../../../../src/anchor/publisher/archive/root/root_store.js');
const { archiveRootCommitment, archiveRowTotal } =
    require('../../../../../../src/anchor/publisher/archive/root/row_root.js');
const { canonicalMerkle } = require('../../../../../../src/anchor/publisher/archive/root/merkle_source.js');
const { proofFromRows } = require('../../../../../../src/api/rest/anchor_rows.js');
const { rootArchiveRoundId } = require('../../../../../../src/anchor/publisher/archive/root/root_canonical.js');
const { foldArchiveSuffix } = require('../../../../../../src/anchor/publisher/fold/wrapper_canonical.js');
const constants = require('../../../../../../src/anchor/publisher/constants.js');

const HUB_ROOT = path.resolve(__dirname, '../../../../../..');
const INDEXER_MERKLE = process.env.XCHAIN_INDEXER_MERKLE ||
    path.join(HUB_ROOT, '..', 'xchain-indexer', 'src', 'consensus', 'merkle.js');
const AUTHOR = 'a'.repeat(64);

// The first `count` vector rows as an archive body, in the frozen kind order.
function vectorBody(count) {
    const body = { v: 1, network: 'regtest', batch_seq: 42, matches: [] };
    for (const [kind, row] of fixture.rows.slice(0, count)) {
        if (!body[kind]) body[kind] = [];
        body[kind].push(row);
    }
    return body;
}

async function storedBatch(count) {
    const body = vectorBody(count);
    const captured = {};
    const pub = Object.assign({
        db: { createAnchorRootBatch: async (batch, rows) => { captured.batch = batch; captured.rows = rows; } }
    }, rootStore);
    await pub.storeSignedRootArchive({
        network: 'regtest', rowRoot: fixture.roots[count], author: AUTHOR, batchSeq: 42,
        rowCount: count, matchCount: body.matches.length, bodyJson: JSON.stringify(body)
    });
    return captured;
}

function storedRows(rows) {
    return rows.map(row => ({
        leaf_index: row.leafIndex, leaf_hash: row.leafHash, kind: row.kind, row_json: row.rowJson
    }));
}

function describeBatch(count) {
    describe(count + ' row batch', function () {
        it('commits the vector root through the canonical helper', function () {
            const commitment = archiveRootCommitment(vectorBody(count));
            expect(commitment.rowCount).to.equal(count);
            expect(commitment.rowRoot).to.equal(fixture.roots[count]);
        });

        it('stores the vector root and every canonical leaf hash', async function () {
            const { batch, rows } = await storedBatch(count);
            expect(batch.rowRoot).to.equal(fixture.roots[count]);
            expect(rows.map(row => row.leafHash)).to.deep.equal(fixture.leaves.slice(0, count));
        });

        it('serves the vector proof for the last leaf', async function () {
            const { rows } = await storedBatch(count);
            const vector = fixture.proofs[count];
            const proof = proofFromRows(storedRows(rows), count, vector.index);
            expect(proof.root).to.equal(fixture.roots[count]);
            expect(proof.siblings).to.deep.equal(vector.siblings);
        });

        it('matches the indexer helper on root and proof', function () {
            if (!fs.existsSync(INDEXER_MERKLE)) this.skip();
            const indexer = require(INDEXER_MERKLE);
            if (typeof indexer.archiveRowRoot !== 'function') this.skip();
            const body = vectorBody(count);
            expect(indexer.archiveRowRoot(body)).to.equal(archiveRootCommitment(body).rowRoot);
            expect(indexer.archiveRowProof(body, fixture.proofs[count].index).siblings)
                .to.deep.equal(fixture.proofs[count].siblings);
        });
    });
}

describe('ANCHOR row root canonical merkle in the hub', function () {
    [3, 5].forEach(describeBatch);

    it('verifies a served proof through the canonical verifier and refuses a wrong depth', function () {
        const merkle = canonicalMerkle();
        const [kind, row] = fixture.rows[4];
        const rowJson = JSON.stringify(row);
        const vector = fixture.proofs[5];
        expect(merkle.verifyArchiveRowProof(fixture.roots[5], 5, kind, rowJson, vector.index, vector.siblings))
            .to.equal(true);
        expect(merkle.verifyArchiveRowProof(fixture.roots[5], 5, kind, rowJson, vector.index,
            vector.siblings.slice(1))).to.equal(false);
    });

    it('refuses a stored proof row whose leaf hash was altered', async function () {
        const { rows } = await storedBatch(3);
        const stored = storedRows(rows);
        stored[1].leaf_hash = 'f'.repeat(64);
        expect(() => proofFromRows(stored, 3, 0)).to.throw('stored leaf hash mismatch');
    });

    it('keeps no hashing of its own beside the canonical helper', function () {
        for (const file of ['src/anchor/publisher/archive/root/root_store.js', 'src/api/rest/anchor_rows.js',
            'src/anchor/publisher/archive/root/row_root.js']) {
            const text = fs.readFileSync(path.join(HUB_ROOT, file), 'utf8');
            expect(text, file).not.to.match(/createHash|XCHAIN_EMPTY_LEAF|XCAROW/);
        }
    });
});

describe('ANCHOR row root frozen constants', function () {
    it('freezes the root round id and the root suffix to the vector bytes', function () {
        const checkpoint = { chain: 'BTC', network: 'regtest', block_index: 100, checkpoint_seq: 7 };
        expect(rootArchiveRoundId(checkpoint, 42)).to.equal(fixture.equivocation_round_id);
        expect(fixture.equivocation_round_id.endsWith('|' + constants.ROOT_ROUND_MARKER)).to.equal(true);
        expect(foldArchiveSuffix({ ARCHIVE_COUNT: 2, MATCH_BATCH_SEQ: 42, ROW_COUNT: 8, MATCH_COUNT: 2,
            ROW_ROOT: fixture.roots[8] })).to.equal(fixture.root_suffix);
    });

    it('reads ANCHOR_ROOT_MAX_ROWS in the commitment and the store alike', async function () {
        const max = constants.ANCHOR_ROOT_MAX_ROWS;
        expect(max).to.equal(10000);
        const body = { matches: Array.from({ length: max + 1 }, (_, index) => ({ match_id: 'm' + index })) };
        expect(archiveRowTotal(body)).to.equal(max + 1);
        expect(() => archiveRootCommitment(body)).to.throw(RangeError);
        const create = sinon.stub().resolves();
        const pub = Object.assign({ db: { createAnchorRootBatch: create } }, rootStore);
        let error;
        try {
            await pub.storeProposedRootArchive({
                network: 'regtest', rowRoot: 'b'.repeat(64), author: AUTHOR, batchSeq: 1,
                rowCount: max + 1, matchCount: max + 1, bodyJson: JSON.stringify(body)
            });
        } catch (caught) { error = caught; }
        expect(error && error.message).to.equal('archive root batch counts or status are invalid');
        expect(create.called).to.equal(false);
    });
});
