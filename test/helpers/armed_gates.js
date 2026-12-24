'use strict';

// Copyright © 2025-2026 Dankest, LLC
// Based on XChain Platform by Dankest, LLC - https://dankest.llc
//
// SPDX-License-Identifier: AGPL-3.0-or-later

const gateRegistry = require('../../src/consensus/gate_registry.js');

const SUPERSESSION_MARKER = 'anchor_supersession_marker_activation.ANCHOR_SUPERSESSION_MARKER_ACTIVATION';
const STABLE_DUE = 'anchor_stable_due_activation.ANCHOR_STABLE_DUE_ACTIVATION';

// Arm `key` from `floor` on every network, for as long as the sinon stub stands. A
// height at or past the unarmed sentinel stays dark, as the registry itself answers.
function armGate(sinon, key, floor = 0){
    const real = gateRegistry.activeAt;
    return sinon.stub(gateRegistry, 'activeAt').callsFake((name, network, coin, height, time) =>
        name === key ? coin === 'BTC' && height >= floor && height < gateRegistry.UNARMED
            : real(name, network, coin, height, time));
}

module.exports = { SUPERSESSION_MARKER, STABLE_DUE, armGate };
