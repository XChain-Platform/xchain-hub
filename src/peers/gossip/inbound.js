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
const { getLogger } = require('../../observability');
const logger = getLogger();
const PeerMessages = require('./messages.js');
const {
    RELAY_AUTH_TYPE, relayBinding, recordDirectHubAdvertisement
} = require('./inbound_helpers.js');
const { handleInbound } = require('./handle_inbound.js');

class PeerInbound {

    handleInbound(ws, rawData, knownAddr) {
        return handleInbound(this, ws, rawData, knownAddr);
    }

    // Relay a message to all peers except the source ws and the original sender.
    // Skipping the sender prevents the message from echoing back to the originator
    // via a different ws (e.g., our outbound to a peer who reached us via their
    // outbound), which both wastes bandwidth and trips the self-connection guard
    // on the other side when the receiving ws is freshly opened.
    relay(envelope, sourceWs) {
        const relayed = { ...envelope };
        delete relayed.relay_auth;
        // Preserve the v1.0.10 full-copy relay authenticator whenever it still
        // fits the v1 transport. Only a payload that the old duplicated form
        // could never relay switches to the digest binding understood by fixed
        // peers. Receivers accept both forms during the rolling window.
        relayed.relay_auth = this.buildEnvelope(RELAY_AUTH_TYPE, relayBinding(relayed, false));
        let serialized = JSON.stringify(relayed);
        const relayLimit = PeerMessages.outboundFrameLimit(envelope.type, true, this.config);
        if (Buffer.byteLength(serialized, 'utf8') > relayLimit) {
            relayed.relay_auth = this.buildEnvelope(RELAY_AUTH_TYPE, relayBinding(relayed, true));
            serialized = JSON.stringify(relayed);
        }
        // A legacy peer can author a frame above this hub's configured ceiling.
        // Digest authentication removes the relay-only duplicate, but cannot shrink
        // the original signed envelope. Do not enter send() when that still cannot fit.
        if (Buffer.byteLength(serialized, 'utf8') > relayLimit) return;
        for (let [addr, peer] of this.peers) {
            if (addr === envelope.sender) continue;
            if (peer.ws && peer.ws !== sourceWs && peer.ws.readyState === WebSocket.OPEN) {
                this.send(peer.ws, serialized, envelope.type, true);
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

        peer._connectEmitted = true;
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
