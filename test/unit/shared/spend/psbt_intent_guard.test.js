/*********************************************************************
 *
 * Copyright © 2025-2026 Dankest, LLC
 * Based on XChain Platform by Dankest, LLC - https://dankest.llc
 *
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 **********************************************************************
 *
 * Unit tests: src/lib/guards/psbt_intent_guard.js
 *
 ********************************************************************/

'use strict';

const assert  = require('assert');
const { signReconciled } = require('../../../../src/lib/guards/psbt_intent_guard.js');
const { ADDRESS, OTHER_SCRIPT, SEGWIT_ADDRESS, foreignInputPsbtForAction,
    foreignInputToPublisherPsbtForAction, oneInputSegwitPsbtForAction, psbtForAction,
    twoInputSegwitPsbtForAction } = require('../../../helpers/valid_psbt.js');

const ACTION = 'SEND|0|TOK|1|1RecipientAAAAAAAAAAAAAAAAAAAAAAAA|m';

function intent(){
    return {
        coin: 'BTC',
        network: 'regtest',
        address: ADDRESS,
        maxFeeSats: '2000',
        payload: ACTION,
        who: 'test publisher'
    };
}

describe('psbt_intent_guard', function(){
    registerOutputCases();
    registerInputCases();
});

function registerOutputCases(){
    it('signs a zero-value carrier with change to the stated address', async function(){
        const psbt = psbtForAction(ACTION);
        let signed = 0;
        const result = await signReconciled(async value => {
            signed++;
            assert.strictEqual(value, psbt);
            return 'signed';
        }, { psbt, encoding: 'OP_RETURN' }, intent());

        assert.strictEqual(result, 'signed');
        assert.strictEqual(signed, 1);
    });

    it('signs an honest two-input segwit PSBT carrying hash-bound prev transactions', async function(){
        const psbt = twoInputSegwitPsbtForAction(ACTION);
        let signed = 0;
        const checkedIntent = Object.assign(intent(), { address: SEGWIT_ADDRESS });

        await signReconciled(async () => { signed++; return 'signed'; },
            { psbt, encoding: 'OP_RETURN' }, checkedIntent);
        assert.strictEqual(signed, 1);
    });

    it('refuses an encoder-added payment before the wallet hook runs', async function(){
        const psbt = psbtForAction(ACTION, { outputScript: OTHER_SCRIPT });
        let signed = 0;

        await assert.rejects(
            signReconciled(async () => { signed++; }, { psbt, encoding: 'OP_RETURN' }, intent()),
            /UNRECONCILED_OUTPUT|does not reconcile/);
        assert.strictEqual(signed, 0);
    });

    it('refuses a fee above the absolute cap before signing', async function(){
        const psbt = psbtForAction(ACTION, { outputValue: 97000n });
        let signed = 0;

        await assert.rejects(
            signReconciled(async () => { signed++; }, { psbt, encoding: 'OP_RETURN' }, intent()),
            /FEE_OVER_CAP|does not reconcile/);
        assert.strictEqual(signed, 0);
    });

    it('refuses a substituted action before the wallet hook runs', async function(){
        const psbt = psbtForAction('SEND|0|TOK|2|1RecipientBBBBBBBBBBBBBBBBBBBBBBBB|m');
        let signed = 0;

        await assert.rejects(
            signReconciled(async () => { signed++; }, { psbt, encoding: 'OP_RETURN' }, intent()),
            /does not carry the action|CARRIER_ACTION_MISMATCH/);
        assert.strictEqual(signed, 0);
    });
}

function registerInputCases(){
    it('refuses an encoder-added input that the publisher address does not own', async function(){
        const psbt = foreignInputPsbtForAction(ACTION);
        let signed = 0;

        // Paying the foreign owner is refused by the SDK reconcile before the ownership check.
        await assert.rejects(
            signReconciled(async () => { signed++; }, { psbt, encoding: 'OP_RETURN' }, intent()),
            error => ['FOREIGN_INPUT', 'UNRECONCILED_OUTPUT'].includes(error.code));
        assert.strictEqual(signed, 0);

        // Everything paid back to the publisher, whose address parses on this network:
        // only the ownership check can refuse it.
        const paidBack = foreignInputToPublisherPsbtForAction(ACTION);
        const mainnetIntent = Object.assign(intent(), { network: 'mainnet' });
        await assert.rejects(
            signReconciled(async () => { signed++; }, { psbt: paidBack, encoding: 'OP_RETURN' }, mainnetIntent),
            error => error.code === 'FOREIGN_INPUT');
        assert.strictEqual(signed, 0);
    });

    it('refuses to sign for a publisher address no coin network can parse', async function(){
        const psbt = psbtForAction(ACTION);
        let signed = 0;
        const checkedIntent = Object.assign(intent(), { address: 'DnotARealAddress' });

        await assert.rejects(
            signReconciled(async () => { signed++; }, { psbt, encoding: 'OP_RETURN' }, checkedIntent),
            error => error.code === 'UNKNOWN_PUBLISHER_ADDRESS');
        assert.strictEqual(signed, 0);
    });

    it('binds inputs to a regtest address while the rail network says mainnet', async function(){
        const psbt = oneInputSegwitPsbtForAction(ACTION);
        let signed = 0;
        const checkedIntent = Object.assign(intent(), { address: SEGWIT_ADDRESS, network: 'mainnet' });

        await signReconciled(async () => { signed++; return 'signed'; },
            { psbt, encoding: 'OP_RETURN' }, checkedIntent);
        assert.strictEqual(signed, 1);

        // With two unsigned inputs no input script may take change back, and the mainnet
        // rail cannot parse the regtest address as a change destination.
        await assert.rejects(
            signReconciled(async () => { signed++; return 'signed'; },
                { psbt: twoInputSegwitPsbtForAction(ACTION), encoding: 'OP_RETURN' }, checkedIntent),
            /UNRECONCILED_OUTPUT|does not reconcile/);
        assert.strictEqual(signed, 1);
    });
}
