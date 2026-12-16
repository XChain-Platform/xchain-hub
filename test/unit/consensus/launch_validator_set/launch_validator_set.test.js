'use strict';

// Copyright © 2025-2026 Dankest, LLC
// SPDX-License-Identifier: AGPL-3.0-or-later

const { expect } = require('chai');
const ValidatorIdentity = require('../../../../src/validators/identity.js');
const gateRegistry = require('../../../../src/consensus/gate_registry.js');
const swq = require('../../../../src/consensus/stake_weighted_quorum.js');
const launchSet = require('../../../../src/consensus/launch_validator_set.js');

const LISTED = gateRegistry.get(launchSet.PUBKEYS)[0];
const OUTSIDER_IDENTITY = new ValidatorIdentity('11'.repeat(32));
const OUTSIDER = OUTSIDER_IDENTITY.getPubkeyHex().toLowerCase();

function rows() {
    return [
        { pubkey: LISTED, source: 'seed-source', weight: '1' },
        { pubkey: OUTSIDER, source: 'outsider-source', weight: '999999999999' },
    ];
}

describe('mainnet launch validator set', function () {
    it('pins the activation, lift and five genesis signing keys in the registry', function () {
        expect(gateRegistry.get(launchSet.ACTIVATION)).to.deep.equal({
            mainnet: 980200, testnet: null, regtest: null,
        });
        expect(gateRegistry.get(launchSet.LIFT)).to.deep.equal({
            mainnet: gateRegistry.UNARMED, testnet: 0, regtest: 0,
        });
        expect(gateRegistry.get(launchSet.PUBKEYS)).to.have.length(5);
    });

    it('keeps listed weight and removes a valid outsider signature with overwhelming stake', function () {
        const payload = 'launch-validator-set-test';
        const signature = OUTSIDER_IDENTITY.sign(payload);
        expect(ValidatorIdentity.verify(payload, signature, OUTSIDER)).to.equal(true);

        const filtered = launchSet.filterValidators(rows(), 'mainnet', 980200);
        expect(filtered.map(row => row.pubkey)).to.deep.equal([LISTED]);
        expect(swq.meetsStakeThreshold(filtered, [OUTSIDER])).to.equal(false);
        expect(swq.meetsStakeThreshold(filtered, [LISTED])).to.equal(true);
    });

    it('leaves pre-activation history, testnet and regtest open', function () {
        expect(launchSet.filterValidators(rows(), 'mainnet', 980199)).to.have.length(2);
        expect(launchSet.filterValidators(rows(), 'testnet', 980200)).to.have.length(2);
        expect(launchSet.filterValidators(rows(), 'regtest', 980200)).to.have.length(2);
    });
});

describe('mainnet launch validator set', function () {
    it('fails closed for invalid or non-numeric mainnet heights', function () {
        const heights = [null, undefined, NaN, '', '980200'];
        for (const height of heights) {
            expect(launchSet.launchRestrictionActive('mainnet', height)).to.equal(true);
            expect(launchSet.filterValidators(rows(), 'mainnet', height)).to.have.length(1);
        }
    });

    it('stays open for invalid or non-numeric testnet heights', function () {
        const heights = [null, undefined, NaN, '', '980200'];
        for (const height of heights) {
            expect(launchSet.launchRestrictionActive('testnet', height)).to.equal(false);
            expect(launchSet.filterValidators(rows(), 'testnet', height)).to.have.length(2);
        }
    });

    it('lifts the restriction exactly at the configured lift height', function () {
        const lift = gateRegistry.get(launchSet.LIFT).mainnet;
        expect(launchSet.filterValidators(rows(), 'mainnet', lift - 1)).to.have.length(1);
        expect(launchSet.filterValidators(rows(), 'mainnet', lift)).to.have.length(2);
    });

    it('recomputes snapshot divisors and preserves the truncation guard', function () {
        const validators = rows();
        validators.truncated = true;
        const filtered = launchSet.filterSnapshot({
            blockIndex: 980200,
            count: 2,
            sourceCount: 2,
            truncated: true,
            validators,
        }, 'mainnet', 980200);
        expect(filtered.count).to.equal(1);
        expect(filtered.sourceCount).to.equal(1);
        expect(filtered.validators.truncated).to.equal(true);
    });
});
