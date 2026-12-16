'use strict';

// Copyright © 2025-2026 Dankest, LLC
// SPDX-License-Identifier: AGPL-3.0-or-later

const rollcallGates = require('../../consensus/gates/rollcall_gates_gate.js');
const launchValidatorSet = require('../../consensus/launch_validator_set.js');

function responsibleRulesFiltered(responsible, blockIndex, network) {
    return responsible === true && rollcallGates.isRollcallGatesActive(blockIndex, network);
}

function weightSnapshotParams(capability, blockIndex, minStake, rulesFiltered) {
    const params = { capability: capability, block_index: blockIndex };
    if (minStake !== null) params.min_stake = minStake;
    if (rulesFiltered) params.rules_filtered = true;
    return params;
}

function weightSnapshotKey(network, capability, blockIndex, minStake, rulesFiltered) {
    return (rulesFiltered ? 'wr:' : 'w:') + network + ':' + capability + ':' + blockIndex + ':' +
        (minStake === null ? '' : minStake);
}

function filterValidators(snapshot, validators, blockIndex) {
    return launchValidatorSet.filterValidators(validators, snapshot.netKey(), blockIndex);
}

module.exports = {
    responsibleRulesFiltered,
    weightSnapshotParams,
    weightSnapshotKey,
    filterValidators,
};
