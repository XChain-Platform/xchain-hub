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
 * XChain Hub - Oracle: PRICE batch stamp admission
 *
 * One predicate for every write a verified batch makes to batch_block_time and
 * for the landed note it hands the publisher.
 *
 ********************************************************************/

'use strict';

const gateRegistry = require('../consensus/gate_registry');

const STAMP_ADMISSION_KEY =
    'oracle/price_batch_stamp_admission.PRICE_BATCH_STAMP_ADMISSION_ACTIVATION';
const ADMITTED_SET_KEY = 'price_fee_batch_landed_activation.PRICE_LANDING_CHAINS';

// Whether a verified PRICE batch on `chain` stamps its block clock as the landing clock of
// its rounds. Judged on the batch's signed BTC anchor, so one batch on one chain gets the same
// answer on every hub and in every ingest order. Below the activation every chain stamps its clock;
// at or above it only a coin in the network's price_fee_batch_landed_activation set does.
function admitsBatchStamp(network, chain, btcBlockHeight) {
    if (gateRegistry.activeAt(STAMP_ADMISSION_KEY, network, 'BTC', btcBlockHeight, null) !== true)
        return true;
    return inAdmittedSet(network, chain);
}

function inAdmittedSet(network, chain) {
    const sets = gateRegistry.get(ADMITTED_SET_KEY) || {};
    const set = Object.prototype.hasOwnProperty.call(sets, network) ? sets[network] : [];
    return Array.isArray(set) && set.includes(String(chain || '').trim().toUpperCase());
}

// Whether some anchor exists at which a batch on `chain` stamps no landing clock:
// false while the row is unarmed on `network`, and for a coin in the set.
function mayRefuseStamp(network, chain) {
    if (inAdmittedSet(network, chain)) return false;
    return gateRegistry.activeAt(STAMP_ADMISSION_KEY, network, 'BTC', gateRegistry.UNARMED - 1, null) === true;
}

// The anchor filter a retraction's orphaned-landing reset applies to the retracted rows of
// `chain`, or null where every anchor stamps the chain's clock.
function stampAnchorFilter(network, chain) {
    if (!mayRefuseStamp(network, chain)) return null;
    return anchor => admitsBatchStamp(network, chain, anchor);
}

module.exports = { STAMP_ADMISSION_KEY, admitsBatchStamp, stampAnchorFilter };
