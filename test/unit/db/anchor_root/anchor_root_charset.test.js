'use strict';

// Copyright (c) 2025-2026 Dankest, LLC
// SPDX-License-Identifier: AGPL-3.0-or-later

// Every leaf hash is SHA-256 over the exact UTF-8 bytes of row_json, and a proof served
// from the store re-hashes what the store returns. On a utf8mb3 column a 4-byte
// character is refused or cut, so a stored row would no longer prove against the
// on-chain root. Three arms: the definition a fresh hub creates, the dated migration an
// existing hub applies, and a store and read through the real query methods.

const fs = require('fs');
const path = require('path');
const { expect } = require('chai');
const merkle = require('../../../../src/consensus/merkle.js');
const files = require('../../../../src/db/schema/sql_migration_files.js');
const { planEndState, schemaModel, unmetEndState } = require('../../../../src/db/schema/migration_end_state.js');
const rootStore = require('../../../../src/anchor/publisher/archive/root/root_store.js');
const { proofFromRows } = require('../../../../src/api/rest/anchor_rows.js');
const { rootStoreDb } = require('./support/root_store_fake.js');

const SQL_DIR = path.join(__dirname, '..', '..', '..', '..', 'src', 'sql');
const MIGRATION = '2026-12-19-anchor-root-row-mirror-feed.sql';
const LEAF_TEXT = [['anchor_root_batches', 'body_json', 'longtext'], ['anchor_root_rows', 'row_key', 'varchar'],
    ['anchor_root_rows', 'row_json', 'longtext']];
const FOUR_BYTE = 'pay \u{1F600} back';

function declared(table, column) {
    const line = fs.readFileSync(path.join(SQL_DIR, table + '.sql'), 'utf8').split('\n')
        .find(l => new RegExp('^\\s*' + column + '\\s').test(l));
    expect(line, table + '.' + column + ' is no longer declared').to.exist;
    const m = /CHARACTER SET (\w+) COLLATE (\w+)/i.exec(line);
    return m ? { charset: m[1].toLowerCase(), collation: m[2].toLowerCase() } : null;
}

function migrationShortfall(liveCharset) {
    const statements = files.splitMigrationStatements(files.readMigration(path.join(SQL_DIR, 'migrations'), MIGRATION));
    const columns = LEAF_TEXT.map(([t, c, dt]) => ({ t, c, dt, cs: liveCharset, len: dt === 'varchar' ? 512 : null }))
        .concat([{ t: 'anchor_root_batches', c: 'id', dt: 'bigint' }, { t: 'anchor_root_rows', c: 'id', dt: 'bigint' }]);
    const indexes = [{ t: 'anchor_root_batches', i: 'uq_anchor_root_batch_id', c: 'id', nu: 0 },
        { t: 'anchor_root_rows', i: 'uq_anchor_root_row_id', c: 'id', nu: 0 }];
    return { statements, unmet: unmetEndState(planEndState(statements), schemaModel(columns, indexes)) };
}

async function storeAndProve(charsetOverrides) {
    const body = { v: 1, network: 'regtest', batch_seq: 3,
        matches: [{ match_id: 'm-1', memo: FOUR_BYTE }, { match_id: 'm-2' }] };
    const details = { network: 'regtest', rowRoot: merkle.archiveRowRoot(body), author: 'a'.repeat(64),
        batchSeq: 3, rowCount: 2, matchCount: 2, bodyJson: JSON.stringify(body) };
    const db = rootStoreDb(charsetOverrides);
    await Object.assign({ db }, rootStore).storeAnchoredRootArchive(details);
    const rows = await db.findAnchorRootProofRows('regtest', details.rowRoot);
    const leaf = merkle.toHex(merkle.leafHash(merkle.joinFields(['XCAROW', '1', 'matches', String(rows[0].row_json)])));
    return { details, db, rows, leaf, expected: merkle.toHex(merkle.archiveRowLeaves(body)[0]) };
}

describe('anchored row store keeps every leaf byte for byte', function () {
    describe('the definition (what a fresh hub gets from verifyTables)', function () {
        for (const [table, column] of LEAF_TEXT) {
            it(table + '.' + column + ' is utf8mb4 with a binary collation', function () {
                expect(declared(table, column)).to.deep.equal({ charset: 'utf8mb4', collation: 'utf8mb4_bin' });
            });
        }
        it('control: a hex column stays ascii', function () {
            expect(declared('anchor_root_rows', 'leaf_hash')).to.deep.equal({ charset: 'ascii', collation: 'ascii_bin' });
        });
    });

    describe('the dated migration (what a deployed hub gets)', function () {
        it('restates all three leaf text columns as utf8mb4_bin', function () {
            const { statements } = migrationShortfall('utf8mb4');
            for (const [table, column] of LEAF_TEXT)
                expect(statements.some(s => s.includes('`' + table + '`') && s.includes('`' + column + '`') &&
                    /utf8mb4 COLLATE utf8mb4_bin NOT NULL/.test(s)), column).to.equal(true);
        });
        it('stays pending on a hub whose columns are still utf8mb3', function () {
            expect(migrationShortfall('utf8mb3').unmet).to.have.lengthOf(LEAF_TEXT.length);
        });
        it('is baselined on a hub already at utf8mb4 with both id keys', function () {
            expect(migrationShortfall('utf8mb4').unmet).to.deep.equal([]);
        });
    });

    describe('a store and read through the query methods', function () {
        it('keeps the leaf hash and proof of a row holding a 4-byte character', async function () {
            const { details, rows, leaf, expected } = await storeAndProve();
            expect(String(rows[0].row_json)).to.include(FOUR_BYTE);
            expect(leaf).to.equal(expected);
            expect(String(rows[0].leaf_hash)).to.equal(expected);
            const proof = proofFromRows(rows, 2, 0);
            expect(proof.root).to.equal(details.rowRoot);
        });

        it('control: a utf8mb3 row_json cuts the character and the stored row no longer proves', async function () {
            const { rows, leaf, expected } = await storeAndProve({ row_json: 'utf8' });
            expect(leaf).to.not.equal(expected);
            expect(() => proofFromRows(rows, 2, 0)).to.throw();
        });
    });
});
