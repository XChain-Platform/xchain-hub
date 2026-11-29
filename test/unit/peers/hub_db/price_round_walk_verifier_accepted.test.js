'use strict';

// Copyright © 2025-2026 Dankest, LLC
// SPDX-License-Identifier: AGPL-3.0-or-later
// GENERATED

const sinon = require('sinon');
const { expect } = require('chai');
const { verifierAccepted, logRefusal } =
    require('../../../../src/peers/hub_db/price_round_walk.js');

describe('price round verifier verdict acceptance', function () {
    it('accepts only explicit successful verdicts', function () {
        for (const verdict of [undefined, 0, '', {}]) {
            expect(verifierAccepted(verdict)).to.equal(false);
        }
        expect(verifierAccepted(true)).to.equal(true);
        expect(verifierAccepted({ ok: true })).to.equal(true);
    });

    it('logs malformed verdicts as refusals', function () {
        const warn = sinon.spy();
        const catchup = { logger: { warn } };
        const walk = { refusalLines: 0, table: 'price_snapshots', peer: 'peer-a' };

        for (const verdict of [undefined, 0, '', {}]) {
            logRefusal(catchup, walk, { id: 7 }, verdict);
        }

        expect(warn.callCount).to.equal(4);
        for (const call of warn.getCalls()) {
            expect(call.args[0]).to.include('malformed verifier verdict');
        }
    });
});
