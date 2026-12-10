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
const coins      = require('../../../src/coins');
const proxyquire = require('proxyquire').noCallThru();

function registerConsensusPinTests() {
    describe('consensus config pin', () => {
        const { CONSENSUS_CONFIG_PIN } = require('../../../src/coins/consensus_pin.js');

        it('pins match the canonical hashes for every armed network/coin', () => {
            for(const net of coins.NETWORKS){
                const pin = CONSENSUS_CONFIG_PIN[net];
                expect(pin, net).to.have.all.keys(coins.ALLOWED_COINS);
                for(const tick of coins.ALLOWED_COINS)
                    expect(pin[tick], `${tick}/${net}`).to.equal(coins.consensusHash(tick, net));
            }
        });

        it('mainnet pins cover every shipped coin', () => {
            expect(CONSENSUS_CONFIG_PIN.mainnet).to.have.all.keys(coins.ALLOWED_COINS);
        });

        it('verifyConsensusPin passes for every shipped network', () => {
            expect(coins.verifyConsensusPin('testnet')).to.deep.equal({ ok: true, skipped: false });
            expect(coins.verifyConsensusPin('regtest')).to.deep.equal({ ok: true, skipped: false });
            expect(coins.verifyConsensusPin('mainnet')).to.deep.equal({ ok: true, skipped: false });
        });

        describe('mainnet boot verification', () => {
            it('accepts the shipped coin files without skipping verification', () => {
                expect(coins.verifyConsensusPin('mainnet')).to.deep.equal({ ok: true, skipped: false });
            });

            for(const tick of coins.ALLOWED_COINS){
                it(`refuses a tampered ${tick} mainnet consensus subset`, () => {
                    const bundled = require(`../../../src/coins/${tick}.js`);
                    const tampered = JSON.parse(JSON.stringify(bundled));
                    tampered.networks.mainnet.firstBlock += 1;
                    const bootCoins = proxyquire('../../../src/coins', {
                        [`./${tick}.js`]: tampered,
                    });
                    expect(() => bootCoins.verifyConsensusPin('mainnet'))
                        .to.throw(`CONSENSUS CONFIG PIN MISMATCH for ${tick}/mainnet`);
                });
            }
        });

        it('consensusHashes returns a hash for every coin', () => {
            const h = coins.consensusHashes('regtest');
            expect(Object.keys(h)).to.deep.equal(coins.ALLOWED_COINS);
            expect(h.BTC).to.match(/^[0-9a-f]{64}$/);
        });
    });
}

describe('coins registry', () => {
    registerConsensusPinTests();
});
