'use strict';

// Copyright © 2025–2026 Dankest, LLC
// SPDX-License-Identifier: AGPL-3.0-or-later

const sinon = require('sinon');
const { expect } = require('chai');
const ConfigParams = require('../../../src/hub/config_params.js');

function parsed(text) { return JSON.parse(text); }

describe('ConfigParams prototype key boundary', function () {
    it('rejects forbidden path segments before proposing or writing', async function () {
        for (const input of [
            '{"bitcoin":{"__proto__":{"indexer":{"host":"x"}}}}',
            '{"__proto__":{"mainnet":{"indexer":{"host":"x"}}}}',
            '{"constructor":{"prototype":{"indexer":{"host":"x"}}}}'
        ]) {
            const params = new ConfigParams();
            params.db = { setParams: sinon.stub().resolves() };
            params.consensus = { propose: sinon.stub().resolves() };
            let error;
            try { await params.addParametersFromJson(parsed(input)); } catch (err) { error = err; }
            expect(error && error.message).to.contain('is not allowed');
            expect(params.consensus.propose.called).to.equal(false);
            expect(params.db.setParams.called).to.equal(false);
        }
    });

    it('skips forbidden committed segments but stores valid siblings', async function () {
        const params = new ConfigParams();
        params.db = { setParams: sinon.stub().resolves() };
        const input = parsed('{"bitcoin":{"__proto__":{"x":{"host":"bad"}},"mainnet":{"indexer":{"host":"safe"}}}}');
        await params.applyConfig(input);
        expect(params.db.setParams.calledOnce).to.equal(true);
        expect(params.db.setParams.firstCall.args[0]).to.deep.equal([
            { coin: 'bitcoin', network: 'mainnet', module: 'indexer', paramName: 'host', paramValue: 'safe' }
        ]);
    });
});
