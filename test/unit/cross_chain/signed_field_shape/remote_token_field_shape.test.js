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

const remote = require('../../../../src/cross_chain/remote_token_snapshots.js');

function leaderRow() {
    return remote.buildRemoteTokenSnapshot('regtest', 840000, 'DOGE', {
        action_index: 91, give_tick: 'ART', give_decimals: 0,
        give_owner: 'doge-owner-address', source: 'doge-owner-address'
    });
}

describe('remote token snapshot signed field shape', function () {
    it('accepts the honest scalar leader row', function () {
        expect(remote.remoteTokenRowShapeOk(leaderRow())).to.equal(true);
    });

    it('refuses integer fields wrapped in arrays that stringify to the signed bytes', function () {
        for (const field of ['decimals', 'source_action_index', 'snapshot_block']) {
            const leader = leaderRow();
            const wrapped = Object.assign({}, leader, { [field]: [leader[field]] });
            expect(remote.canonicalRemoteTokenSnapshot(wrapped, 0), field)
                .to.equal(remote.canonicalRemoteTokenSnapshot(leader, 0));
            expect(remote.remoteTokenRowShapeOk(wrapped), field).to.equal(false);
        }
    });
});
