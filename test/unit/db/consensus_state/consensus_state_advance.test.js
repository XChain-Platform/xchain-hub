'use strict';

const { expect } = require('chai');
const sinon = require('sinon');
const methods = require('../../../../src/db/consensus_state.js');

describe('consensus state sequence advance', function () {
    afterEach(() => sinon.restore());

    it('updates last_seq only when the incoming numeric value is greater', async function () {
        const db = { doQuery: sinon.stub().resolves([]) };
        await methods.advanceConsensusSeq.call(db, 'last_seq', 1129);

        expect(db.doQuery.calledOnce).to.equal(true);
        const [sql, params] = db.doQuery.firstCall.args;
        expect(sql).to.include('CAST(value AS UNSIGNED) < CAST(? AS UNSIGNED)');
        expect(params).to.deep.equal(['last_seq', '1129', '1129', '1129']);
    });
});
