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
const ReorgHandler = require('../../../../src/anchor/reorg_handler');
const { createMockHub } = require('../../../helpers/mockHub');

function handlerWithMinValidators(minValidators) {
    const hub = createMockHub({ network: 'regtest' });
    hub.getConsensus.returns({ minValidators });
    return new ReorgHandler(hub);
}

describe('reorg snapshot federation config signals', function () {
    let priorSeeds;

    beforeEach(function () {
        priorSeeds = process.env.SEED_NODES;
        delete process.env.SEED_NODES;
    });

    afterEach(function () {
        if (priorSeeds === undefined) delete process.env.SEED_NODES;
        else process.env.SEED_NODES = priorSeeds;
    });

    it('uses the consensus minimum before validators and peers load', function () {
        expect(handlerWithMinValidators(3).isFederatedReorg()).to.equal(true);
    });

    it('uses configured seeds before validators and peers load', function () {
        process.env.SEED_NODES = 'seed-a';
        expect(handlerWithMinValidators(1).isFederatedReorg()).to.equal(true);
    });

    it('keeps a standalone hub outside federation handling', function () {
        expect(handlerWithMinValidators(1).isFederatedReorg()).to.equal(false);
        expect(handlerWithMinValidators('invalid').isFederatedReorg()).to.equal(false);
    });

    it('refuses an unlocked local reorg when a declared federation has no BTC tip', async function () {
        let error;
        try {
            await handlerWithMinValidators(3).localReorgSnapshotContext();
        } catch (err) {
            error = err;
        }
        expect(error).to.be.an('error').with.property('message')
            .that.includes('deterministic stamped federation snapshot');
    });

    it('leaves the no-tip standalone control inactive', async function () {
        const context = await handlerWithMinValidators(1).localReorgSnapshotContext();
        expect(context).to.deep.equal({ active: false, refused: false });
    });
});
