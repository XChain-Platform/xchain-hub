'use strict';

// Copyright © 2025-2026 Dankest, LLC
// Based on XChain Platform by Dankest, LLC - https://dankest.llc
//
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// This file is part of XChain Platform. Licensed under the GNU Affero
// General Public License v3.0 or later; see LICENSE.md.

const gateRegistry = require('../gate_registry.js');
const GATE = 'consensus/pbft/future_view_activation.PBFT_CERTIFIED_VIEW_ACTIVATION';
const PBFT_CERTIFIED_VIEW_ACTIVATION = gateRegistry.get(GATE);

function isCertifiedViewRatified(network) {
    const threshold = gateRegistry.get(GATE)[network];
    return Number.isSafeInteger(threshold) && threshold >= 0 && threshold < gateRegistry.UNARMED;
}

function isCertifiedViewActive(blockHeight, network) {
    const threshold = gateRegistry.get(GATE)[network];
    return isCertifiedViewRatified(network) &&
        Number.isSafeInteger(blockHeight) && blockHeight >= threshold;
}

module.exports = { PBFT_CERTIFIED_VIEW_ACTIVATION, isCertifiedViewActive, isCertifiedViewRatified };
