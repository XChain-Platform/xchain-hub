'use strict';

// Copyright © 2025–2026 Dankest, LLC
// Based on XChain Platform by Dankest, LLC – https://dankest.llc
//
// SPDX-License-Identifier: AGPL-3.0-or-later

const sinon = require('sinon');
const { expect } = require('chai');
const { buildGovernanceRpc } = require('../../../../src/api/rpc/governance');
const { buildAnchorRpc } = require('../../../../src/api/rpc/anchor');
const HubGovernance = require('../../../../src/hub/governance');
const Governance = require('../../../../src/validators/governance');
const ReorgHandler = require('../../../../src/anchor/reorg_handler');
const { createMockHub } = require('../../../helpers/mockHub');

describe('operational RPC filters', function () {
    afterEach(function () { sinon.restore(); });

    it('forwards proposal_id through getproposals', async function () {
        const engineHub = createMockHub();
        const hub = new HubGovernance();
        hub.governance = new Governance(engineHub);
        const rpc = buildGovernanceRpc({ hub });
        await rpc.getproposals({
            status: 'passed', parameter: 'GAS_PRICE', proposal_id: 'proposal-old', limit: 500
        });
        const [sql, args] = engineHub.db.doQuery.firstCall.args;
        expect(sql).to.include('status = ? AND parameter = ? AND proposal_id = ?');
        expect(args).to.deep.equal(['passed', 'GAS_PRICE', 'proposal-old']);
    });

    it('forwards typed filters through getreorghistory', async function () {
        const engineHub = createMockHub();
        const hub = new HubGovernance();
        hub.reorgHandler = new ReorgHandler(engineHub);
        const rpc = buildAnchorRpc({ hub });
        await rpc.getreorghistory({
            chain: 'BTC', status: 'confirmed', reorg_height: 840000, limit: 500
        });
        const [sql, args] = engineHub.db.doQuery.firstCall.args;
        expect(sql).to.include('source_chain = ? AND status = ? AND reorg_height = ?');
        expect(args).to.deep.equal(['BTC', 'confirmed', 840000]);
    });

    it('rejects invalid reorg history filter types before the hub read', async function () {
        const hub = { getReorgHistory: sinon.stub().resolves([]) };
        const rpc = buildAnchorRpc({ hub });
        for (const params of [
            { chain: 7 }, { status: false }, { reorg_height: '840000' },
            { reorg_height: -1 }, { reorg_height: Number.MAX_SAFE_INTEGER + 1 }
        ]) {
            const result = await rpc.getreorghistory(params);
            expect(result).to.have.property('error');
        }
        expect(hub.getReorgHistory.callCount).to.equal(0);
    });

    it('rejects a non-string proposal_id before the hub read', async function () {
        const hub = { getProposals: sinon.stub().resolves([]) };
        const rpc = buildGovernanceRpc({ hub });
        for (const proposal_id of [7, true, {}, ['a']]) {
            const result = await rpc.getproposals({ proposal_id });
            expect(result).to.have.property('error');
        }
        expect(hub.getProposals.callCount).to.equal(0);
    });
});
