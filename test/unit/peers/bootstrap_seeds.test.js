'use strict';

// Copyright © 2025-2026 Dankest, LLC
// SPDX-License-Identifier: AGPL-3.0-or-later

const { expect } = require('chai');
const PeerManager = require('../../../src/peers/manager');

// Ports on the validator hosts that answer for a hub that is not a validator.
const NON_VALIDATOR_PORTS = ['10000', '10001'];

function endpoint(seed) {
    const match = /^ws:\/\/(validator0([1-5])\.xchain\.io):(\d+)$/.exec(seed);
    expect(match, seed + ' is not a validator endpoint').to.not.equal(null);
    return { number: Number(match[2]), port: match[3] };
}

describe('PeerManager bootstrap seeds', function () {
    it('names each mainnet validator on its own published port, never a non-validator hub', function () {
        const seeds = PeerManager.bootstrapSeeds('mainnet');
        expect(seeds).to.have.length(5);
        const numbers = seeds.map((seed) => {
            const { number, port } = endpoint(seed);
            expect(NON_VALIDATOR_PORTS, seed + ' names a non-validator hub port').to.not.include(port);
            expect(port, seed).to.equal(String(10020 + number));
            return number;
        });
        expect(numbers.slice().sort()).to.deep.equal([1, 2, 3, 4, 5]);
    });

    it('keeps every testnet seed on the shared testnet port', function () {
        const seeds = PeerManager.bootstrapSeeds('testnet');
        expect(seeds).to.have.length(5);
        for (const seed of seeds) expect(endpoint(seed).port, seed).to.equal('10002');
    });

    it('matches the network name without regard to case', function () {
        expect(PeerManager.bootstrapSeeds('MAINNET')).to.deep.equal(PeerManager.bootstrapSeeds('mainnet'));
    });

    it('offers no public seed to regtest or an unknown network', function () {
        for (const network of ['regtest', '', undefined, null, 'constructor', '__proto__', 'toString']) {
            expect(PeerManager.bootstrapSeeds(network), String(network)).to.deep.equal([]);
        }
    });
});
