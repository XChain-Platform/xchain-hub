'use strict';

// Copyright © 2025–2026 Dankest, LLC
// Based on XChain Platform by Dankest, LLC – https://dankest.llc
//
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// This file is part of XChain Platform. Licensed under the GNU Affero
// General Public License v3.0 or later; see LICENSE.md. A commercial
// license (without AGPL source-disclosure terms) is available -
// contact legal@dankest.llc.

const { expect } = require('chai');
const testDb = require('../../helpers/testDb');

describe('Integration: consensus sequence advances on MariaDB', function () {
    before(async function () {
        try { await testDb.setup(); } catch (e) {
            console.warn('MariaDB unavailable; skipping the consensus sequence advance test');
        }
    });

    beforeEach(async function () {
        if (!testDb.isAvailable()) return this.skip();
        await testDb.truncateAll();
    });

    after(async function () { await testDb.teardown(); });

    it('keeps 1130 when a late writer advances last_seq to 1129', async function () {
        const db = testDb.getDb();

        await db.advanceConsensusSeq('last_seq', 1130);
        await db.advanceConsensusSeq('last_seq', 1129);

        expect(await db.getLastSeq()).to.equal(1130);
    });
});
