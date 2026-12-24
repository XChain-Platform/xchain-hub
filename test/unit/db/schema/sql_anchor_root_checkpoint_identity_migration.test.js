'use strict';

const fs = require('fs');
const path = require('path');
const { expect } = require('chai');
const { migrationMode, splitMigrationStatements } = require('../../../../src/db/schema/sql_migration_files.js');
const { planEndState } = require('../../../../src/db/schema/migration_end_state.js');

const FILE = path.join(__dirname, '..', '..', '..', '..', 'src', 'sql', 'migrations',
    '2026-12-23-anchor-root-checkpoint-identity.sql');

describe('anchor root checkpoint identity migration', function () {
    it('auto-adds all three nullable recovery columns', function () {
        const raw = fs.readFileSync(FILE, 'utf8');
        expect(migrationMode(raw)).to.equal('auto');
        const plan = planEndState(splitMigrationStatements(raw));
        expect(plan.unknown).to.deep.equal([]);
        expect(plan.columns.map(item => item.table + '.' + item.column)).to.deep.equal([
            'anchor_root_batches.chain',
            'anchor_root_batches.block_index',
            'anchor_root_batches.checkpoint_seq'
        ]);
    });
});
