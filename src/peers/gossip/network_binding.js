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
 * XChain Hub - Gossip Network Binding
 *
 ********************************************************************/

'use strict';

const gateRegistry = require('../../consensus/gate_registry.js');
const ValidatorIdentity = require('../../validators/identity.js');
const { notePeerReject } = require('../../consensus/diagnostics.js');
const { getLogger } = require('../../observability');
const logger = getLogger();

const ENVELOPE_NETWORK_BINDING_ACTIVATION =
    'peers/gossip/network_binding.ENVELOPE_NETWORK_BINDING_ACTIVATION';
const COMPATIBILITY_WINDOW_SECONDS = 24 * 60 * 60;
const DIAGNOSTIC_TYPE = 'HEARTBEAT';

function timestampSeconds(timestamp) {
    return Math.floor(Number(timestamp) / 1000);
}

function bindingPhase(network, timestamp) {
    const at = timestampSeconds(timestamp);
    if (!gateRegistry.activeAt(ENVELOPE_NETWORK_BINDING_ACTIVATION,
        network, null, null, at)) return 'legacy';
    if (gateRegistry.activeAt(ENVELOPE_NETWORK_BINDING_ACTIVATION,
        network, null, null, at - COMPATIBILITY_WINDOW_SECONDS)) return 'strict';
    return 'compatibility';
}

// Keep `sig` valid for an old verifier while adding a second signature that
// binds the deployment network for upgraded verifiers.
function signEnvelope(identity, envelope, network) {
    const phase = bindingPhase(network, envelope.timestamp);
    if (phase === 'legacy') {
        envelope.sig = identity.signEnvelope(envelope);
        return phase;
    }
    envelope.sig = identity.sign(ValidatorIdentity.getLegacySignablePayload(envelope));
    envelope.net = network;
    envelope.net_sig = identity.signEnvelope(envelope);
    return phase;
}

function legacyVerdict(envelope, phase) {
    return {
        allowed: true,
        payload: ValidatorIdentity.getLegacySignablePayload(envelope),
        signature: envelope.sig,
        legacySoftware: phase !== 'legacy',
        diagnosticOnly: phase === 'strict' && envelope.type === DIAGNOSTIC_TYPE,
        rejectAfterVerify: phase === 'strict' && envelope.type !== DIAGNOSTIC_TYPE
    };
}

// Decide the canonical and signature before Ed25519 work. A mismatched network
// fails without crypto. Strict legacy messages authenticate before they are
// classified as old software, so an unknown key cannot blame a named validator.
function verification(pm, envelope, outcome) {
    const network = String(pm.config.HUB_NETWORK || '').toLowerCase();
    const phase = bindingPhase(network, envelope.timestamp);
    if (phase === 'legacy') return legacyVerdict(envelope, phase);
    if (envelope.net === undefined) {
        return legacyVerdict(envelope, phase);
    }
    if (envelope.net !== network) {
        if (outcome) outcome.reason = 'wrong_network';
        return { allowed: false };
    }
    return {
        allowed: true,
        payload: ValidatorIdentity.getSignablePayload(envelope),
        signature: envelope.net_sig,
        legacySoftware: false,
        diagnosticOnly: false
    };
}

function acceptVerified(binding, outcome) {
    if (outcome && binding.legacySoftware) {
        outcome.legacySoftware = true;
        outcome.diagnosticOnly = binding.diagnosticOnly;
    }
    if (!binding.rejectAfterVerify) return true;
    if (outcome) outcome.reason = 'old_software';
    return false;
}

function reportAccepted(pm, envelope, verdict) {
    if (!verdict.legacySoftware) return;
    if (!pm.networkBindingWarnedAt) pm.networkBindingWarnedAt = new Map();
    const now = Date.now();
    const previous = pm.networkBindingWarnedAt.get(envelope.sender) || 0;
    const interval = parseInt(pm.config.RULES_WARN_INTERVAL_MS) || (30 * 60 * 1000);
    if (now - previous < interval) return;
    pm.networkBindingWarnedAt.set(envelope.sender, now);
    logger.warn('P2P: peer ' + envelope.sender +
        ' is running old software without network-bound signatures; ' +
        (verdict.diagnosticOnly ? 'using verified heartbeat for upgrade alarm only' :
            'accepting messages during the compatibility window'));
}

function reportRejected(envelope, verdict, peer) {
    if (verdict.reason === 'old_software') {
        logger.warn('P2P: peer ' + envelope.sender +
            ' is running old software without network-bound signatures; dropping message');
        notePeerReject({ peer, reason: 'old_software' });
        return true;
    }
    if (verdict.reason === 'wrong_network') {
        logger.warn('P2P: Network mismatch from ' + envelope.sender + '; dropping message');
        notePeerReject({ peer, reason: 'wrong_network' });
        return true;
    }
    return false;
}

module.exports = {
    ENVELOPE_NETWORK_BINDING_ACTIVATION,
    COMPATIBILITY_WINDOW_SECONDS,
    bindingPhase,
    signEnvelope,
    verification,
    acceptVerified,
    reportAccepted,
    reportRejected
};
