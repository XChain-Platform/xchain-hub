'use strict';

const { expect } = require('chai');
const sinon = require('sinon');
const { mountAnchorQuarantineRoutes } = require('../../../../src/api/rest/anchor_quarantine.js');

describe('GET /anchor/quarantine', function () {
    it('serves a bounded read-only page for the selected network', async function () {
        let handler;
        const app = { get: (path, fn) => { expect(path).to.equal('/anchor/quarantine'); handler = fn; } };
        const db = { findAnchorRowQuarantine: sinon.stub().resolves([{ kind: 'bridge_transfers' }]) };
        mountAnchorQuarantineRoutes(app, { hub: { network: 'testnet', db } });
        const response = { status: sinon.stub().returnsThis(), json: sinon.spy() };
        await handler({ query: { limit: '9999', offset: '2' } }, response);
        expect(db.findAnchorRowQuarantine.calledOnceWith('testnet', 1000, 2)).to.equal(true);
        expect(response.json.firstCall.args[0].rows).to.have.length(1);
    });

    it('rejects an unknown network without touching the database', async function () {
        let handler;
        const app = { get: (_path, fn) => { handler = fn; } };
        const db = { findAnchorRowQuarantine: sinon.stub() };
        mountAnchorQuarantineRoutes(app, { hub: { network: 'testnet', db } });
        const response = { status: sinon.stub().returnsThis(), json: sinon.spy() };
        await handler({ query: { network: 'unknown' } }, response);
        expect(response.status.calledOnceWith(400)).to.equal(true);
        expect(db.findAnchorRowQuarantine.called).to.equal(false);
    });
});
