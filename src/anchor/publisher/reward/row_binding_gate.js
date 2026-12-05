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
 ********************************************************************/

'use strict';

const gateRegistry = require('../../../consensus/gate_registry.js');

const REWARD_ROW_BINDING_ACTIVATION =
    'anchor/publisher/reward/row_binding_gate.REWARD_ROW_BINDING_ACTIVATION';

function isRewardRowBindingActive(network, snapshotBlock){
    const row = gateRegistry.get(REWARD_ROW_BINDING_ACTIVATION);
    const threshold = row[String(network)];
    if(!Number.isFinite(threshold) || threshold >= gateRegistry.UNARMED) return false;
    return gateRegistry.activeAt(
        REWARD_ROW_BINDING_ACTIVATION, String(network), 'BTC', Number(snapshotBlock), null);
}

module.exports = { REWARD_ROW_BINDING_ACTIVATION, isRewardRowBindingActive };
