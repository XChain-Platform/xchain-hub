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
const proxyquire = require('proxyquire');

const ah = require('../../../../src/lib/admission_height.js');
const gateRegistry = require('../../../../src/consensus/gate_registry.js');
const { AdmissionHeightWatermark } = require('../../../../src/peers/hub_db/admission_height_watermark.js');
const { activationHeight } = require('../../../../src/consensus/gates/mirror_admission_margin_gate.js');
const { AdmissionHeightWatermark: ConfiguredWatermark } = proxyquire(
    '../../../../src/peers/hub_db/admission_height_watermark.js', {
        '../../config': { '@noCallThru': true },
    });

const WINDOWS = {
    XDEX_ROUND_MAX_LIFETIME_MS:        400000,
    ATTESTATION_ROUND_TIMEOUT_MS:      100000,
    ANCHOR_ROUND_TIMEOUT_MS:           100000,
    ORACLE_ROUND_INTERVAL:             200000,
    ADMISSION_ORACLE_INGEST_WINDOW_MS: 200000,
};
const ACTIVATION_KEY = 'mirror_admission_margin_activation.ADMIT_CHAIN_MARGIN_ACTIVATION';

describe('admission chain margin stamp', function () {
    it('stamps each chain with the margin selected for that chain and rail', function () {
        expect(ah.admitBlocks(['BTC', 'DOGE', 'LTC'], { BTC: 100, DOGE: 100, LTC: 100 },
            'bridge_transfers', 'regtest')).to.deep.equal({ BTC: 104, DOGE: 114, LTC: 114 });
        expect(ah.admitBlocks(['DOGE'], { DOGE: 100 },
            'price_snapshots', 'regtest')).to.deep.equal({ DOGE: 116 });
        expect(ah.admitBlocks(['LTC'], { LTC: 100 },
            'price_snapshots', 'regtest')).to.deep.equal({ LTC: 117 });
    });

    it('keeps the legacy LTC stamp below testnet activation and follows mainnet', function () {
        const activation = activationHeight('LTC', 'testnet');
        expect(activation).to.be.within(4900001, 9999999999);
        const mainnetActivation = gateRegistry.get(ACTIVATION_KEY)['LTC:mainnet'];
        expect(activationHeight('LTC', 'mainnet')).to.equal(mainnetActivation);
        expect(ah.admitBlocks(['LTC'], { LTC: activation - 18 },
            'bridge_transfers', 'testnet')).to.deep.equal({ LTC: activation - 14 });
        expect(ah.admitBlocks(['LTC'], { LTC: activation - 18 },
            'price_snapshots', 'testnet')).to.deep.equal({ LTC: activation - 14 });
        const mainnetTip = 3000000;
        const mainnetMargin = Number.isFinite(mainnetActivation) &&
            mainnetTip + 14 >= mainnetActivation ? 14 : 4;
        expect(ah.admitBlocks(['LTC'], { LTC: mainnetTip },
            'bridge_transfers', 'mainnet')).to.deep.equal({ LTC: mainnetTip + mainnetMargin });
    });

    it('switches margins only when the stamped height reaches the activation', function () {
        const activation = activationHeight('DOGE', 'testnet');
        expect(ah.admitBlocks(['DOGE'], { DOGE: activation - 15 },
            'bridge_transfers', 'testnet')).to.deep.equal({ DOGE: activation - 11 });
        expect(ah.admitBlocks(['DOGE'], { DOGE: activation - 14 },
            'bridge_transfers', 'testnet')).to.deep.equal({ DOGE: activation });
    });

    it('uses the stamped row era when checking a late finalization', function () {
        const activation = activationHeight('DOGE', 'testnet');
        const w = new ConfiguredWatermark(Object.assign({ HUB_NETWORK: 'testnet' }, WINDOWS));
        w.setFloor({ bridge_transfers: { DOGE: activation - 10 } });

        expect(w.isLateFinalization('bridge_transfers',
            { admit_block_doge: activation - 1 }, 0)).to.equal(null);
        expect(w.isLateFinalization('bridge_transfers',
            { admit_block_doge: activation }, 0)).to.deep.include({
                chain: 'DOGE', reason: 'round abandoned', watermark: activation - 10,
                admitBlock: activation,
            });
    });

    it('uses the activated DOGE margin at the late-finalization boundary', function () {
        const w = new AdmissionHeightWatermark(Object.assign({ HUB_NETWORK: 'regtest' }, WINDOWS));
        w.observeTip('DOGE', 101, 0);

        expect(w.isLateFinalization('bridge_transfers',
            { admit_block_doge: 110 }, 600000)).to.deep.include({
                chain: 'DOGE', reason: 'round abandoned', watermark: 100, admitBlock: 110,
            });
        expect(w.isLateFinalization('bridge_transfers',
            { admit_block_doge: 115 }, 600000)).to.equal(null);
    });
});
