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
const sinon = require('sinon');

const remote = require('../../../../src/cross_chain/remote_token_snapshots.js');
const admissionHeight = require('../../../../src/lib/admission_height.js');

function leaderRow() {
    return remote.buildRemoteTokenSnapshot('regtest', 840000, 'DOGE', {
        action_index: 91, give_tick: 'ART', give_decimals: 0,
        give_owner: 'doge-owner-address', source: 'doge-owner-address'
    });
}

describe('remote token snapshot signed field shape', function () {
    afterEach(function () { sinon.restore(); });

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

    it('refuses array-wrapped admission columns before follower adoption', async function () {
        const honest = Object.assign(leaderRow(), admissionHeight.admitBlocksToColumns({
            BTC: 840004, DOGE: 5000004, LTC: 3000004
        }));
        for (const field of ['admit_block_btc', 'admit_block_ltc', 'admit_block_doge']) {
            const wrapped = Object.assign({}, honest, { [field]: [honest[field]] });
            expect(remote.remoteTokenRowShapeOk(wrapped), field).to.equal(false);
            expect(await remote.enginePart.validateRemoteTokenSnapshot.call({
                network: 'regtest', resolveSnapshotBlock: async () => 840000
            }, wrapped), field).to.equal(false);
        }
    });

    it('refuses an array-wrapped admission column at the finalized-row writer', async function () {
        const row = Object.assign(leaderRow(), admissionHeight.admitBlocksToColumns({
            BTC: 840004, DOGE: 5000004, LTC: 3000004
        }), { admit_block_btc: [840004] });
        const insert = sinon.stub().resolves({ affectedRows: 1 });
        const forget = sinon.spy();
        const engine = Object.assign({
            _remoteTokenInflight: new Set([row.snapshot_id]),
            db: { insertRemoteTokenSnapshot: insert },
            remoteTokenConsensus: { forgetFinalized: forget },
            persistCapabilitySnapshot: sinon.stub().resolves(true),
            resolveBtcChainId: sinon.stub().resolves('chain-id')
        }, remote.enginePart);

        let error = null;
        try {
            await engine.writeFinalizedRemoteTokenSnapshot({ match: row, signatures: [], view: 0 });
        } catch (caught) {
            error = caught;
        }
        expect(error).to.be.instanceOf(Error);
        expect(insert.called).to.equal(false);
        expect(forget.calledOnceWith(row.snapshot_id)).to.equal(true);
        expect(engine._remoteTokenInflight.has(row.snapshot_id)).to.equal(false);
    });
});
