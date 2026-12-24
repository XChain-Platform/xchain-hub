/*********************************************************************
 *
 * Copyright © 2025–2026 Dankest, LLC
 * Based on XChain Platform by Dankest, LLC – https://dankest.llc
 *
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * This file is part of XChain Platform. Licensed under the GNU Affero
 * General Public License v3.0 or later; see LICENSE.md. A commercial
 * license (without AGPL source-disclosure terms) is available -
 * contact legal@dankest.llc.
 *
 **********************************************************************
 *
 * XChain Hub - PBFT Consensus Engine: config round abandon-and-retry gate
 *
 * At and above this time gate a timed-out config round is abandoned and its
 * config re-proposed at a later sequence, and config VIEW_CHANGE and NEW_VIEW
 * messages are dropped without moving the local view.
 *
 ********************************************************************/

'use strict';

const gateRegistry = require('../gate_registry.js');

const GATE = 'consensus/pbft/abandon_retry.CONFIG_ROUND_ABANDON_RETRY_ACTIVATION';

function active(network, now = Date.now()) {
    return gateRegistry.activeAt(GATE, network, null, null, Math.floor(now / 1000));
}

module.exports = { GATE, active };
