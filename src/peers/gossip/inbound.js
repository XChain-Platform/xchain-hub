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
 * XChain Hub - P2P Inbound Messages
 *
 * Everything an arriving frame passes before the fan-out sees it: JSON and
 * shape, replay freshness, the per-peer rate ceiling, signature verification
 * and its two distinct rejections, peer registration, and the relay onward.
 *
 ********************************************************************/

const WebSocket = require('ws');
const nodeUtil = require('node:util');
const { notePeerReject, stampRemoteIp } = require('../../consensus/diagnostics');
const { getLogger } = require('../../observability');
const logger = getLogger();
const { normalizeApiUrl } = require('../hub_advertisement.js');
const NetworkBinding = require('./network_binding.js');
const { establishedLinkLimit, admitVerifiedSigner } = require('./signer_rate.js');

const RELAY_AUTH_TYPE = 'P2P_RELAY_AUTH';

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

function relayBinding(envelope) {
    const binding = {
        id: envelope.id,
        type: envelope.type,
        sender: envelope.sender,
        timestamp: envelope.timestamp
    };
    if (Object.prototype.hasOwnProperty.call(envelope, 'data')) binding.data = envelope.data;
    if (Object.prototype.hasOwnProperty.call(envelope, 'sig_pubkey')) binding.sig_pubkey = envelope.sig_pubkey;
    if (Object.prototype.hasOwnProperty.call(envelope, 'sig')) binding.sig = envelope.sig;
    return binding;
}

function relayAuthenticator(pm, envelope) {
    if (!Object.prototype.hasOwnProperty.call(envelope, 'relay_auth')) return undefined;
    const auth = validateInboundEnvelope(pm, envelope.relay_auth);
    if (!auth || auth.type !== RELAY_AUTH_TYPE ||
        !nodeUtil.isDeepStrictEqual(auth.data, relayBinding(envelope))) return null;
    return auth;
}

function authenticatedConnectionEnvelope(pm, ws, envelope, knownAddr) {
    const relayAuth = relayAuthenticator(pm, envelope);
    if (relayAuth === null) return null;
    const connectionEnvelope = relayAuth || envelope;
    if (!admitMessageRate(pm, ws, connectionEnvelope, knownAddr)) return null;
    const verdict = {};
    if (relayAuth && !pm.verifySignature(relayAuth, verdict)) {
        reportUnverified(pm, ws, relayAuth, verdict);
        return null;
    }
    if (relayAuth) NetworkBinding.reportAccepted(pm, relayAuth, verdict);
    return connectionEnvelope;
}

// The per-link rate ceiling. False means the message was dropped by it.
function admitMessageRate(pm, ws, envelope, knownAddr) {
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
    const rateCeil = pm.peers.has(knownAddr || ws._peerAddr) ? establishedLinkLimit(pm) : pm.msgRateLimit;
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
    if (firstFromOutbound) pm.emit('peer:connect', peerAddr);
    peer.lastSeen = Date.now();
    recordDirectHubAdvertisement(peer, peer.validatorAddr || peerAddr, envelope);
    if (inheritedFeedUrl) pm.emit('peer:connect', envelope.sender);
}

class PeerInbound {

    handleInbound(ws, rawData, knownAddr) {
        const envelope = parseInboundEnvelope(this, rawData);
        if (!envelope) return;

        const connectionEnvelope = authenticatedConnectionEnvelope(this, ws, envelope, knownAddr);
        if (!connectionEnvelope) return;

        // Self-connection guard
        if (connectionEnvelope.sender === this.validatorAddr) {
            if (ws._peerAddr === null) {
                ws.close(1000, 'self-connection');
            } else if (knownAddr) {
                this.dropSelfPeer(ws, knownAddr);
            }
            return;
        }

        // Two very different faults share this return path: a key we do not
        // authenticate at all (never staked, stake not yet activated, wrong key)
        // and a signature that fails to verify. The peer being dropped only ever
        // sees OUR log line, so the two are named apart; the drop itself, and the
        // membership-before-crypto order that produces it, are unchanged. No extra
        // throttling here: the per-link rate limit above already bounds this line,
        // exactly as it did for the single invalid-signature message.
        const verdict = {};
        if (!this.verifySignature(envelope, verdict)) {
            reportUnverified(this, ws, envelope, verdict);
            return;
        }
        NetworkBinding.reportAccepted(this, envelope, verdict);
        // A strict-era legacy heartbeat proves who needs an upgrade, but it is
        // alarm-only. Its unsigned network origin cannot safely affect peer
        // registration, advertisements, rule tallies, events, dedup, or relay.
        if (verdict.diagnosticOnly) return;

        if (knownAddr === null && ws._peerAddr === null) {
            ws._peerAddr = connectionEnvelope.sender;
            this.registerInboundPeer(ws, connectionEnvelope.sender, connectionEnvelope);
        }

        const peerAddr = knownAddr || ws._peerAddr;
        const peer = this.peers.get(peerAddr);
        if (peer && (!peer.validatorAddr || peer.validatorAddr === connectionEnvelope.sender)) {
            notePeerMessage(this, peer, peerAddr, connectionEnvelope, knownAddr);
        }

        // Update DB (fire and forget). validator_id is peerAddr (the immediate ws peer
        // that delivered the message), NOT envelope.sender. The latter is the original
        // publisher and will diverge from peerAddr on relayed messages.
        if (peerAddr) this.recordPeer(peerAddr, peerAddr, false);

        if (this.seenIds.has(envelope.id)) return;
        if (!admitVerifiedSigner(this, envelope, verdict)) return;
        this.addToDedup(envelope.id);
        emitInboundEvents(this, ws, envelope);

        this.relay(envelope, ws);
    }

    // Relay a message to all peers except the source ws and the original sender.
    // Skipping the sender prevents the message from echoing back to the originator
    // via a different ws (e.g., our outbound to a peer who reached us via their
    // outbound), which both wastes bandwidth and trips the self-connection guard
    // on the other side when the receiving ws is freshly opened.
    relay(envelope, sourceWs) {
        const relayed = { ...envelope };
        delete relayed.relay_auth;
        relayed.relay_auth = this.buildEnvelope(RELAY_AUTH_TYPE, relayBinding(relayed));
        const serialized = JSON.stringify(relayed);
        for (let [addr, peer] of this.peers) {
            if (addr === envelope.sender) continue;
            if (peer.ws && peer.ws !== sourceWs && peer.ws.readyState === WebSocket.OPEN) {
                this.send(peer.ws, serialized);
            }
        }
    }

    dropSelfPeer(ws, addr) {
        const peer = this.peers.get(addr);
        if (!peer || peer.ws !== ws) return;
        peer.selfConnection = true;
        peer.state = 'self';
        if (peer.reconnectTimer) clearTimeout(peer.reconnectTimer);
        this.peers.delete(addr);
        logger.warn('P2P: outbound dial to ' + addr + ' reached this hub itself; dropping connection');
        ws.close(1000, 'local listener');
    }

    registerInboundPeer(ws, addr, envelope) {
        let existing = this.peers.get(addr);

        // If we already have an outbound connection to this peer, keep the outbound
        // and close the inbound to avoid duplicates
        if (existing && existing.ws && existing.ws.readyState === WebSocket.OPEN && !existing.inbound) {
            ws._peerAddr = addr;
            // Use the inbound ws for receiving but don't replace the outbound
            return;
        }

        const peer = {
            ws:             ws,
            state:          'open',
            lastSeen:       Date.now(),
            reconnectDelay: this.config.P2P_RECONNECT_BASE || 2000,
            reconnectTimer: null,
            inbound:        true,
            feedUrl:        this.validatorFeedUrls.get(addr) || null,
            validatorAddr:  addr
        };
        this.peers.set(addr, peer);
        if (envelope) recordDirectHubAdvertisement(peer, addr, envelope);

        this.emit('peer:connect', addr);
        logger.info('Inbound peer connected: ' + addr);
    }

    removeInboundPeer(ws) {
        // Only the peers-map cleanup is gated on ws._peerAddr. That field is set in
        // registerInboundPeer, which runs only once an inbound frame has cleared the
        // JSON/type/timestamp/rate/signature checks, whereas the per-IP count is
        // incremented for EVERY accepted socket. Gating the decrement on it too leaked
        // the increment on every pre-auth close (self-connection guard, rate-limited
        // drop, malformed frame, bad signature, connect-then-idle, port scan), so
        // ipConnectionCounts climbed monotonically until the IP reached
        // maxConnectionsPerIp and was refused inbound peering for the rest of the
        // process lifetime: a per-IP partition of the gossip mesh every consensus
        // engine rides, and co-located validators behind one egress IP hit it first.
        let addr = ws._peerAddr;
        if (addr) {
            let peer = this.peers.get(addr);
            if (peer && peer.ws === ws) {
                peer.state = 'closed';
                peer.ws = null;
                this.emit('peer:disconnect', addr);
                logger.info('Inbound peer disconnected: ' + addr);

                // Clean up if it was inbound-only (no reconnect for inbound)
                if (peer.inbound) {
                    this.peers.delete(addr);
                }
            }
        }

        // Decrement per-IP connection count. Clearing ws._remoteIp makes the release
        // idempotent: a counter decremented twice under-counts just as permanently as
        // one never decremented at all, and nothing reads the field after close (the
        // rate-key read in handleInbound is message-time only).
        if (ws._remoteIp) {
            let count = (this.ipConnectionCounts.get(ws._remoteIp) || 1) - 1;
            if (count <= 0) this.ipConnectionCounts.delete(ws._remoteIp);
            else this.ipConnectionCounts.set(ws._remoteIp, count);
            ws._remoteIp = null;
        }
    }
}

module.exports = PeerInbound;
