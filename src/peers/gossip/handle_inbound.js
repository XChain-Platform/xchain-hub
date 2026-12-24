/*********************************************************************
 * Copyright © 2025-2026 Dankest, LLC
 * SPDX-License-Identifier: AGPL-3.0-or-later
 * XChain Hub - inbound gossip admission
 ********************************************************************/

'use strict';

const { getLogger } = require('../../observability');
const logger = getLogger();
const NetworkBinding = require('./network_binding.js');
const { admitVerifiedSigner } = require('./signer_rate.js');
const PeerMessages = require('./messages.js');
const {
    inboundFrameBytes, isKnownMemberEnvelope, parseInboundEnvelope,
    authenticatedConnectionEnvelope, admitMessageRate, reportUnverified,
    notePeerMessage, emitInboundEvents
} = require('./inbound_helpers.js');

function admitFrame(pm, ws, rawData, knownAddr){
    const frameBytes = inboundFrameBytes(rawData);
    if (frameBytes > PeerMessages.P2P_LEGACY_FINALIZED_MAX_BYTES) {
        logger.warn('P2P: dropping inbound frame over the legacy compatibility limit (' +
            frameBytes + ' bytes)');
        ws.close(1009, 'frame too large');
        return null;
    }
    const preauthOversized = frameBytes > PeerMessages.P2P_PREAUTH_MAX_BYTES;
    if (preauthOversized && ws._p2pAuthenticated !== true) {
        logger.warn('P2P: dropping oversized frame from an unauthenticated socket (' +
            frameBytes + ' bytes)');
        ws.close(1009, 'frame too large');
        return null;
    }
    const rateAdmitted = preauthOversized
        ? admitMessageRate(pm, ws, null, knownAddr, true) : false;
    if (preauthOversized && !rateAdmitted) return null;
    const envelope = parseInboundEnvelope(pm, rawData);
    if (!envelope) return null;
    const legacyFinalized = envelope.type === 'XANC_FINALIZED';
    const inboundLimit = legacyFinalized
        ? PeerMessages.P2P_LEGACY_FINALIZED_MAX_BYTES
        : PeerMessages.P2P_SEND_MAX_BYTES;
    if (frameBytes > inboundLimit) {
        logger.warn('P2P: dropping oversized inbound ' + envelope.type + ' frame (' +
            frameBytes + ' bytes)');
        return null;
    }
    const connectionEnvelope = authenticatedConnectionEnvelope(
        pm, ws, envelope, knownAddr, rateAdmitted);
    return connectionEnvelope ? { envelope, connectionEnvelope, preauthOversized } : null;
}

function verifyForAcceptance(pm, ws, knownAddr, admitted){
    const { envelope, connectionEnvelope, preauthOversized } = admitted;
    if (connectionEnvelope.sender === pm.validatorAddr) {
        if (ws._peerAddr === null) ws.close(1000, 'self-connection');
        else if (knownAddr) pm.dropSelfPeer(ws, knownAddr);
        return false;
    }
    const verdict = {};
    if (!pm.verifySignature(envelope, verdict)) {
        reportUnverified(pm, ws, envelope, verdict);
        return false;
    }
    NetworkBinding.reportAccepted(pm, envelope, verdict);
    if (verdict.diagnosticOnly) return false;
    if (preauthOversized && !isKnownMemberEnvelope(pm, envelope)) return false;
    if (pm.seenIds.has(envelope.id)) return false;
    if (!admitVerifiedSigner(pm, envelope, verdict)) return false;
    pm.addToDedup(envelope.id);
    if (!envelope.relay_auth && isKnownMemberEnvelope(pm, envelope))
        ws._p2pAuthenticated = true;
    return true;
}

function recordAccepted(pm, ws, knownAddr, admitted){
    const { envelope, connectionEnvelope } = admitted;
    if (knownAddr === null && ws._peerAddr === null) {
        ws._peerAddr = connectionEnvelope.sender;
        pm.registerInboundPeer(ws, connectionEnvelope.sender, connectionEnvelope);
    }
    const peerAddr = knownAddr || ws._peerAddr;
    const peer = pm.peers.get(peerAddr);
    if (peer && (!peer.validatorAddr || peer.validatorAddr === connectionEnvelope.sender))
        notePeerMessage(pm, peer, peerAddr, connectionEnvelope, knownAddr);
    if (peerAddr) pm.recordPeer(peerAddr, peerAddr, false);
    emitInboundEvents(pm, ws, envelope);
    pm.relay(envelope, ws);
}

function handleInbound(pm, ws, rawData, knownAddr){
    const admitted = admitFrame(pm, ws, rawData, knownAddr);
    if(!admitted || !verifyForAcceptance(pm, ws, knownAddr, admitted)) return;
    recordAccepted(pm, ws, knownAddr, admitted);
}

module.exports = { handleInbound };
