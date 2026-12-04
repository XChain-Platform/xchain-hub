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
 * WebSocket server factory registry.
 */

'use strict';

const DefaultWebSocket = require('ws');
const { CappedWebSocket } = require('../capped_websocket.js');

const HUB_DB_SUBSCRIBER_MAX_PAYLOAD = 64 * 1024;

function hubDbSubscriber({ WebSocket = DefaultWebSocket } = {}) {
    return new WebSocket.Server({
        noServer: true,
        maxPayload: HUB_DB_SUBSCRIBER_MAX_PAYLOAD,
        WebSocket: CappedWebSocket
    });
}

function gossip({ WebSocket = DefaultWebSocket, config = {} } = {}) {
    const maxPayload = parseInt(config.P2P_MAX_PAYLOAD, 10) || 1048576;
    return new WebSocket.Server({
        noServer: true,
        maxPayload: config.P2P_MAX_PAYLOAD || 1048576,
        WebSocket: CappedWebSocket,
        maxBufferedBytes: Math.max(16 * 1024 * 1024, 4 * maxPayload)
    });
}

const websocketServerFactories = Object.freeze({ hubDbSubscriber, gossip });

module.exports = { HUB_DB_SUBSCRIBER_MAX_PAYLOAD, websocketServerFactories };
