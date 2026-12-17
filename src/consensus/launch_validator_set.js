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
 * XChain Hub - Mainnet launch validator set
 *
 ********************************************************************/

'use strict';

const gateRegistry = require('./gate_registry.js');

const ACTIVATION = 'launch_validator_set.LAUNCH_VALIDATOR_SET_ACTIVATION';
const LIFT = 'launch_validator_set.LAUNCH_VALIDATOR_SET_LIFT_HEIGHT';
const PUBKEYS = 'launch_validator_set.MAINNET_LAUNCH_VALIDATOR_PUBKEYS';

function launchValidatorPubkeys(registry) {
    return new Set((registry || gateRegistry).get(PUBKEYS).map(pubkey => String(pubkey).toLowerCase()));
}

function launchRestrictionActive(network, blockHeight, registry) {
    if (String(network) !== 'mainnet') return false;
    const gates = registry || gateRegistry;
    if (typeof blockHeight !== 'number' ||
        !Number.isSafeInteger(blockHeight) || blockHeight < 0) return true;
    return gates.activeAt(ACTIVATION, network, 'BTC', blockHeight, null) &&
        !gates.activeAt(LIFT, network, 'BTC', blockHeight, null);
}

function validatorWeightAllowed(pubkey, network, blockHeight, registry) {
    if (!launchRestrictionActive(network, blockHeight, registry)) return true;
    return launchValidatorPubkeys(registry).has(String(pubkey || '').toLowerCase());
}

function filterValidators(validators, network, blockHeight, registry) {
    if (!Array.isArray(validators) || !launchRestrictionActive(network, blockHeight, registry)) return validators;
    const launchSet = launchValidatorPubkeys(registry);
    const filtered = validators.filter(validator =>
        launchSet.has(String(validator && (validator.pubkey || validator.signing_pubkey) || '').toLowerCase()));
    if (validators.truncated === true) filtered.truncated = true;
    return filtered;
}

function filterSnapshot(snapshot, network, blockHeight, registry) {
    if (!snapshot || !Array.isArray(snapshot.validators) ||
        !launchRestrictionActive(network, blockHeight, registry)) return snapshot;
    const validators = filterValidators(snapshot.validators, network, blockHeight, registry);
    const filtered = Object.assign({}, snapshot, {
        validators,
        count: validators.length,
    });
    if (Object.prototype.hasOwnProperty.call(snapshot, 'sourceCount')) {
        filtered.sourceCount = new Set(validators.map(validator => String(validator && validator.source || ''))).size;
    }
    return filtered;
}

module.exports = {
    ACTIVATION,
    LIFT,
    PUBKEYS,
    launchValidatorPubkeys,
    launchRestrictionActive,
    validatorWeightAllowed,
    filterValidators,
    filterSnapshot,
};
