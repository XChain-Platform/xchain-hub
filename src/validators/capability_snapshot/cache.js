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
 *********************************************************************/

'use strict';

module.exports = {

    // Observation failures are telemetry failures, never consensus failures.
    recordWeightSnapshotSafely(capability, blockIndex, minStake, snapshot, recordedAt) {
        try { this.recordWeightSnapshot(capability, blockIndex, minStake, snapshot, recordedAt); }
        catch (err) { /* observation is best-effort telemetry */ }
    },

    // Retain only the classification health needs. Consensus already validated the
    // response before this is called, but this boundary remains total so a bad test
    // double or future caller cannot throw through a consensus snapshot read.
    recordWeightSnapshot(capability, blockIndex, minStake, snapshot, recordedAt) {
        try {
            if (typeof capability !== 'string' || !capability || !Array.isArray(snapshot.validators)) return false;
            if (!Number.isSafeInteger(blockIndex) || blockIndex < 0) return false;
            if (!Number.isFinite(recordedAt) || recordedAt < 0) return false;
            let observation = {
                network: this.netKey(), capability, blockIndex,
                minStake: minStake === null ? null : String(minStake),
                validatorCount: snapshot.validators.length,
                recordedAt
            };
            let key = observationKey(observation);
            this.weightSnapshotObservations.delete(key);
            this.weightSnapshotObservations.set(key, observation);
            trimObservations(this.weightSnapshotObservations);
            return true;
        } catch (err) {
            return false;
        }
    },

    // Return a recent observation at the current threshold and near the requested
    // buried anchor. This never fetches, writes either store or records monitoring.
    getCachedWeightSnapshot(capability, blockIndex, maxAgeMs, maxHeightDistance) {
        try {
            let buried = this.buriedBlockIndex(blockIndex);
            if (buried === null || !validBounds(maxAgeMs, maxHeightDistance)) return null;
            let minStake = this.resolveMinStake(capability, buried);
            if (minStake === null && this.registryReady()) return null;
            let wanted = { network: this.netKey(), capability, minStake };
            return nearestObservation(this.weightSnapshotObservations, wanted, buried,
                maxAgeMs, maxHeightDistance, Date.now());
        } catch (err) {
            return null;
        }
    }
};

function observationKey(observation) {
    let threshold = observation.minStake === null ? '' : observation.minStake;
    return observation.network + ':' + observation.capability + ':' + observation.blockIndex + ':' + threshold;
}

function trimObservations(observations) {
    while (observations.size > 256) observations.delete(observations.keys().next().value);
}

function validBounds(maxAgeMs, maxHeightDistance) {
    return Number.isFinite(maxAgeMs) && maxAgeMs >= 0 &&
        Number.isSafeInteger(maxHeightDistance) && maxHeightDistance >= 0;
}

function observationMatches(observation, wanted, now, maxAgeMs) {
    let threshold = wanted.minStake === null ? null : String(wanted.minStake);
    let age = now - observation.recordedAt;
    return observation.network === wanted.network && observation.capability === wanted.capability &&
        observation.minStake === threshold && age >= 0 && age <= maxAgeMs;
}

function nearestObservation(observations, wanted, buried, maxAgeMs, maxDistance, now) {
    let best = null;
    let bestDistance = Infinity;
    for (let observation of observations.values()) {
        if (!observationMatches(observation, wanted, now, maxAgeMs)) continue;
        let distance = Math.abs(observation.blockIndex - buried);
        if (distance > maxDistance) continue;
        if (distance < bestDistance || (distance === bestDistance &&
            (!best || observation.recordedAt > best.recordedAt))) {
            best = observation;
            bestDistance = distance;
        }
    }
    if (!best) return null;
    return Object.assign({}, best, { validators: best.validatorCount === 0 ? [] : [true] });
}
