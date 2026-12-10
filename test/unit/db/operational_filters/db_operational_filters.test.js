'use strict';

// Copyright © 2025–2026 Dankest, LLC
// Based on XChain Platform by Dankest, LLC – https://dankest.llc
//
// SPDX-License-Identifier: AGPL-3.0-or-later

const { expect } = require('chai');
const Database = require('../../../../src/db');

function recordingDb() {
    const db = Object.create(Database.prototype);
    db.calls = [];
    db.doQuery = async function (sql, args) {
        db.calls.push({ sql, args: args || [] });
        return [];
    };
    return db;
}

describe('operational RPC database filters', function () {
    it('binds proposal_id and preserves the proposal page clamp', async function () {
        const db = recordingDb();
        await db.findGovernanceProposalsFiltered('passed', 'GAS_PRICE', 9999, 'proposal-old');
        expect(db.calls).to.have.length(1);
        expect(db.calls[0].sql).to.include('status = ? AND parameter = ? AND proposal_id = ?');
        expect(db.calls[0].sql).to.match(/ORDER BY created_at DESC, id DESC LIMIT 500$/);
        expect(db.calls[0].args).to.deep.equal(['passed', 'GAS_PRICE', 'proposal-old']);
    });

    it('binds reorg filters and preserves the reorg page clamp', async function () {
        const db = recordingDb();
        await db.findReorgAttestations({
            chain: 'BTC', status: 'confirmed', reorgHeight: 840000, limit: 9999
        });
        expect(db.calls).to.have.length(1);
        expect(db.calls[0].sql).to.include('source_chain = ? AND status = ? AND reorg_height = ?');
        expect(db.calls[0].sql).to.match(/ORDER BY created_at DESC, id DESC LIMIT 500$/);
        expect(db.calls[0].args).to.deep.equal(['BTC', 'confirmed', 840000]);
    });
});
