/*********************************************************************
 * Copyright © 2025-2026 Dankest, LLC
 * SPDX-License-Identifier: AGPL-3.0-or-later
 * XChain Hub - inbound gossip helpers
 ********************************************************************/

'use strict';

const crypto = require('crypto');
const nodeUtil = require('node:util');
const { notePeerReject, stampRemoteIp } = require('../../consensus/diagnostics');
const { getLogger } = require('../../observability');
const logger = getLogger();
const { normalizeApiUrl } = require('../hub_advertisement.js');
const NetworkBinding = require('./network_binding.js');
const { establishedLinkLimit } = require('./signer_rate.js');

const RELAY_AUTH_TYPE = 'P2P_RELAY_AUTH';

function inboundFrameBytes(rawData) {
    if (Buffer.isBuffer(rawData)) return rawData.length;
    if (ArrayBuffer.isView(rawData)) return rawData.byteLength;
    return Buffer.byteLength(String(rawData), 'utf8');
}

function isKnownMemberEnvelope(pm, envelope) {
    if (typeof envelope.sig_pubkey === 'string' && envelope.sig_pubkey) {
        const pk = envelope.sig_pubkey.toLowerCase();
        if (pm.denyPubkeys.has(pk)) return false;
        return Boolean((pm.effectiveSignerSet && pm.effectiveSignerSet.has(pk)) ||
            pm.registryHasPubkey(pk));
    }
    return Boolean(pm.validatorPubkeys && pm.validatorPubkeys.has(envelope.sender));
}

function validateInboundEnvelope(pm, envelope) {
    if (envelope === null || typeof envelope !== 'object' || Array.isArray(envelope)) return null;

    if (!envelope.type || typeof envelope.type !== 'string') return null;
    // No message type is named after an Object.prototype member, and a subscriber that
    // looks the type up in a plain object would resolve one to an inherited value.
    if (Object.hasOwn(Object.prototype, envelope.type)) return null;
    if (!envelope.id   || typeof envelope.id !== 'string')   return null;
    if (!envelope.sender || typeof envelope.sender !== 'string') return null;
    if (typeof envelope.timestamp !== 'number') return null;

    // Timestamp freshness: drop envelopes too far from our clock in either
    // direction. maxSkew is capped at the dedup TTL so a signed envelope
    // cannot be replayed inside the [dedup-expiry, maxSkew] window after its
    // dedup entry is pruned. (Anti-replay for the Option A signed-envelope
    // surface.) Default dedup TTL is 60s; default skew is also 60s.
    const dedupTTL = parseInt(pm.config.P2P_MSG_DEDUP_TTL) || 60000;
    const maxSkew  = Math.min(parseInt(pm.config.P2P_MSG_MAX_SKEW_MS) || dedupTTL, dedupTTL);
    if (Math.abs(Date.now() - envelope.timestamp) > maxSkew) return null;
    return envelope;
}

// The envelope a frame carries, or null when it is not one this hub will look
// at: unparseable, the wrong shape, or timestamped outside the replay window.
function parseInboundEnvelope(pm, rawData) {
    let envelope;
    try {
        envelope = JSON.parse(rawData);
    } catch (e) {
        logger.warn(nodeUtil.format('P2P: Invalid JSON from peer:', e));
        return null;
    }
    return validateInboundEnvelope(pm, envelope);
}

function relayBinding(envelope, compact) {
    const binding = {
        id: envelope.id,
        type: envelope.type,
        sender: envelope.sender,
        timestamp: envelope.timestamp
    };
    if (Object.prototype.hasOwnProperty.call(envelope, 'data')) {
        if (compact) {
            binding.data_sha256 = crypto.createHash('sha256')
                .update(JSON.stringify(envelope.data)).digest('hex');
        } else {
            binding.data = envelope.data;
        }
    }
    if (Object.prototype.hasOwnProperty.call(envelope, 'sig_pubkey')) binding.sig_pubkey = envelope.sig_pubkey;
    if (Object.prototype.hasOwnProperty.call(envelope, 'sig')) binding.sig = envelope.sig;
    return binding;
}

function relayAuthenticator(pm, envelope) {
    if (!Object.prototype.hasOwnProperty.call(envelope, 'relay_auth')) return undefined;
    const auth = validateInboundEnvelope(pm, envelope.relay_auth);
    if (!auth || auth.type !== RELAY_AUTH_TYPE) return null;
    const compact = relayBinding(envelope, true);
    const legacy = relayBinding(envelope, false);
    if (!nodeUtil.isDeepStrictEqual(auth.data, compact) &&
        !nodeUtil.isDeepStrictEqual(auth.data, legacy)) return null;
    return auth;
}

function authenticatedConnectionEnvelope(pm, ws, envelope, knownAddr, rateAdmitted) {
    const relayAuth = relayAuthenticator(pm, envelope);
    if (relayAuth === null) return null;
    const connectionEnvelope = relayAuth || envelope;
    if (!rateAdmitted && !admitMessageRate(pm, ws, connectionEnvelope, knownAddr)) return null;
    const verdict = {};
    if (relayAuth && !pm.verifySignature(relayAuth, verdict)) {
        reportUnverified(pm, ws, relayAuth, verdict);
        return null;
    }
    if (relayAuth) NetworkBinding.reportAccepted(pm, relayAuth, verdict);
    return connectionEnvelope;
}

// The per-link rate ceiling. False means the message was dropped by it.
function admitMessageRate(pm, ws, envelope, knownAddr, oversized) {
    // This pre-verification guard bounds parse and signature work per socket.
    // An established federation link carries traffic relayed for the whole
    // signer set, so its ceiling covers one per-signer budget for every member
    // plus the peer's own traffic. Unknown links keep the tight anti-spam limit.
    //
    // The CEILING is derived from transport-verified identifiers only (knownAddr
    // set by the WS handshake, ws._peerAddr set after the first successfully
    // verified message). envelope.sender is intentionally excluded here because
    // the signature has not been checked yet: using it would let an attacker name
    // a known peer's address in the envelope to claim the higher ceiling for
    // otherwise-unverified traffic (~20x headroom amplification).
    //
    // The bucket KEY is also a transport-verified identifier (ws._remoteIp), never
    // envelope.sender: an unverified connection could otherwise mint a brand-new
    // bucket per message by rotating envelope.sender, so every message would be the
    // first in its window (count=1) and the anti-spam ceiling would never trigger,
    // while peerMsgCounts grew one permanent entry per forged sender. Keying on the
    // connection's remote IP forces all of one connection's pre-verification traffic
    // through a single bucket.
    const ratePeer = knownAddr || ws._peerAddr || ws._remoteIp || envelope.sender;
    const established = pm.peers.has(knownAddr || ws._peerAddr);
    // Signed consensus bursts are isolated again by the verified-signer budget,
    // so the link guard can cover the whole federation. An oversized frame must
    // be counted before parsing and has no proven signer yet; keep that expensive
    // path at the original one-peer ceiling.
    const rateCeil = established
        ? (oversized ? pm.knownMsgRateLimit : establishedLinkLimit(pm))
        : pm.msgRateLimit;
    if (!pm.checkMsgRate(ratePeer, rateCeil)) {
        logger.warn('P2P: Rate limit exceeded for peer ' + ratePeer + '; dropping message');
        notePeerReject({ peer: ratePeer, reason: 'rate_limit' });
        return false;
    }
    return true;
}

// Authentication faults share one drop path but keep distinct operator alarms.
function reportUnverified(pm, ws, envelope, verdict) {
    let peer = ws._remoteIp || envelope.sender;
    if (NetworkBinding.reportRejected(envelope, verdict, peer)) return;
    if (verdict.reason === 'not_in_signer_set') {
        let blocks = pm.constructor.stakeActivationBlocks(pm.config.HUB_NETWORK);
        logger.warn('P2P: sender not in signer set (no active stake or registry entry): ' +
            envelope.sender + '; dropping message' +
            (blocks === null ? '' : ' (a STAKE activates ' + blocks +
                ' blocks after the transaction confirms)'));
        notePeerReject({ peer: peer, reason: 'not_in_signer_set' });
        return;
    }
    logger.warn('P2P: Invalid signature from ' + envelope.sender + '; dropping message');
    notePeerReject({ peer: peer, reason: 'invalid_signature' });
    return;
}

// Call each listener in turn, as emit does, but contain a throw. This runs on the
// socket's 'message' event, where a throw is an uncaught exception that exits the hub,
// and inside emit it would also skip the later listeners and the relay. Async handler
// faults are already only logged; a synchronous one is logged the same way.
function emitContained(pm, envelope, event, ...args) {
    for (const listener of pm.rawListeners(event)) {
        try { listener.apply(pm, args); }
        catch (err) {
            logger.error(nodeUtil.format('P2P: %s listener error for %s from %s:', event, envelope.type,
                envelope.sender, err && err.message ? err.message : err));
        }
    }
}

// The fan-out itself, plus the two typed side channels that ride it.
function emitInboundEvents(pm, ws, envelope) {
    // Consensus sees only the envelope, never the socket, so the one
    // identity a remote cannot mint is stamped on here. Non-enumerable and
    // Symbol-keyed, so it cannot reach a persisted row, a re-broadcast
    // payload or a signature preimage through JSON.stringify.
    stampRemoteIp(envelope, ws._remoteIp);
    emitContained(pm, envelope, 'message', envelope);
    if (envelope.type === 'HEARTBEAT') {
        emitContained(pm, envelope, 'heartbeat', envelope.sender, envelope.timestamp, envelope.data);
        pm.notePeerRules(envelope);
    }
    // Capability gossip; see CapabilityRegistry.
    if (envelope.type === 'CAPABILITY_ACTIVATED' ||
        envelope.type === 'CAPABILITY_DEACTIVATED' ||
        envelope.type === 'CAPABILITY_SELF_TEST') {
        emitContained(pm, envelope, 'capability', envelope);
    }
}

// What a peer proves about itself on its own verified envelopes: the signing key
// it carried (kept for any envelope type, because catch-up peer selection reads
// it where no validators row holds the key) and, on a heartbeat, the API address
// it advertises. getHubAdvertisements still needs both before it lists a hub.
function recordDirectHubAdvertisement(peer, peerAddr, envelope) {
    if (!peer || envelope.sender !== peerAddr) return;
    if (typeof envelope.sig_pubkey !== 'string' || !envelope.sig_pubkey) {
        delete peer.api_url;
        delete peer.signing_pubkey;
        return;
    }
    peer.signing_pubkey = envelope.sig_pubkey.toLowerCase();
    if (envelope.type !== 'HEARTBEAT') return;
    const apiUrl = normalizeApiUrl(envelope.data && envelope.data.api_url);
    if (apiUrl) peer.api_url = apiUrl;
    else delete peer.api_url;
}

// Only the outbound peer's own messages say where its sender serves its feed; a relayed
// message names the original publisher, so recording it would move that feed URL to the relayer.
function isDirectFromOutboundPeer(peer, envelope) {
    return Boolean(peer) && !peer.inbound && Boolean(peer.validatorAddr) && peer.validatorAddr === envelope.sender;
}

function notePeerMessage(pm, peer, peerAddr, envelope, knownAddr) {
    const firstFromOutbound = !peer.inbound && !peer.validatorAddr;
    if (firstFromOutbound) peer.validatorAddr = envelope.sender;
    const inheritedFeedUrl = isDirectFromOutboundPeer(peer, envelope) &&
        pm.recordValidatorFeedUrl(envelope.sender, peer.feedUrl || knownAddr);
    if (firstFromOutbound && !peer._connectEmitted) {
        peer._connectEmitted = true;
        pm.emit('peer:connect', peerAddr);
    }
    peer.lastSeen = Date.now();
    recordDirectHubAdvertisement(peer, peer.validatorAddr || peerAddr, envelope);
    if (inheritedFeedUrl) pm.emit('peer:feed', envelope.sender);
}


module.exports = {
    RELAY_AUTH_TYPE, inboundFrameBytes, isKnownMemberEnvelope, parseInboundEnvelope,
    relayBinding, authenticatedConnectionEnvelope, admitMessageRate, reportUnverified,
    emitInboundEvents, recordDirectHubAdvertisement, notePeerMessage
};

