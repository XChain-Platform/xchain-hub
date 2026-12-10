/*********************************************************************
 *
 * Copyright © 2025-2026 Dankest, LLC
 * Based on XChain Platform by Dankest, LLC - https://dankest.llc
 *
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * This file is part of XChain Platform. Licensed under the GNU Affero
 * General Public License v3.0 or later; see LICENSE.md. A commercial
 * license (without AGPL source-disclosure terms) is available -
 * contact legal@dankest.llc.
 *
 * State checkpoint finalize quorum logging.
 *
 ********************************************************************/

'use strict';

const { expect } = require('chai');
const sinon = require('sinon');
const finalizeMethods = require('../../../../../src/anchor/checkpoint_engine/finalize.js');
const { getLogger } = require('../../../../../src/observability');

const CHECKPOINT = {
    chain: 'BTC', network: 'regtest', block_index: 91,
    checkpoint_seq: 7, snapshot_block: 100,
};

function sig(pubkey){
    return { pubkey, sig: 'signature-' + pubkey };
}

function validator(pubkey, source, weight){
    return { pubkey, source, weight };
}

describe('StateCheckpointEngine finalize count and weighted quorum logs', function () {
    let info;
    let engine;

    beforeEach(function () {
        info = sinon.stub(getLogger(), 'info');
        engine = Object.assign({}, finalizeMethods, {
            _lastCheckpointBtcBlock: null,
            emit: sinon.spy(),
        });
    });

    afterEach(function () {
        sinon.restore();
    });

    it('keeps the signature count when count quorum is the gate', function () {
        const sigs = ['a', 'b', 'c', 'd'].map(sig);
        const validators = sigs.map((row, index) =>
            validator(row.pubkey, 'source-' + index, String(index + 1)));

        engine.advanceLatchAndEmit(CHECKPOINT, sigs, 4, true, {
            weighted: false,
            validators,
        });

        expect(info.firstCall.args[0]).to.include('(4/4 sigs, leader)');
        expect(info.firstCall.args[0]).not.to.include('signed stake');
    });

    it('logs signed stake, total stake and threshold for stake-weighted quorum', function () {
        const validators = [
            validator('a', 'large', '60'),
            validator('b', 'medium', '25'),
            validator('c', 'small-1', '5'),
            validator('d', 'small-2', '4'),
            validator('e', 'small-3', '3'),
            validator('f', 'small-4', '3'),
        ];
        const sigs = ['a', 'c', 'd', 'e'].map(sig);

        engine.advanceLatchAndEmit(CHECKPOINT, sigs, 4, false, {
            weighted: true,
            validators,
        });

        expect(info.firstCall.args[0]).to.include(
            '(signed stake 72/100, threshold >2/3)');
        expect(info.firstCall.args[0]).not.to.include('4/4 sigs');
    });

});

describe('StateCheckpointEngine finalize quorum log fallback', function () {
    let info;
    let engine;

    beforeEach(function () {
        info = sinon.stub(getLogger(), 'info');
        engine = Object.assign({}, finalizeMethods, {
            _lastCheckpointBtcBlock: null,
            emit: sinon.spy(),
        });
    });

    afterEach(function () {
        sinon.restore();
    });

    it('emits with the count log when weighted stake formatting throws', function () {
        const validators = [validator('a', '', '60')];
        const sigs = [sig('a')];

        engine.advanceLatchAndEmit(CHECKPOINT, sigs, 1, true, {
            weighted: true,
            validators,
        });

        expect(info.firstCall.args[0]).to.include('(1/1 sigs, leader)');
        expect(info.firstCall.args[0]).not.to.include('signed stake');
        sinon.assert.calledOnceWithExactly(
            engine.emit, 'checkpoint:finalized', { checkpoint: CHECKPOINT, signatures: sigs });
    });
});
