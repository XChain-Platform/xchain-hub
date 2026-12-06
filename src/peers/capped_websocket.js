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
 * WebSocket class whose every send refuses to grow a socket's unsent
 * buffer past a hard ceiling. A server built with
 * `{ WebSocket: CappedWebSocket }` hands out only instances of this class,
 * so a reply path added later cannot bypass the ceiling by calling `send`
 * through another name. The ceiling sits above the per-sink limits the
 * broadcasters already apply and is reached only by a peer that has stopped
 * reading; that socket is terminated, which frees its buffer at once.
 */

'use strict';

const WebSocket = require('ws');

const DEFAULT_MAX_BUFFERED_BYTES = 16 * 1024 * 1024;

function resolveCeiling(options) {
    const raw = options && options.maxBufferedBytes;
    return Number.isSafeInteger(raw) && raw > 0 ? raw : DEFAULT_MAX_BUFFERED_BYTES;
}

class CappedWebSocket extends WebSocket {
    constructor(address, protocols, options) {
        super(address, protocols, options);
        const opts = options || (protocols && typeof protocols === 'object' && !Array.isArray(protocols) ? protocols : null);
        this.maxBufferedBytes = resolveCeiling(opts);
        this.sendBufferRefusals = 0;
    }

    send(data, options, cb) {
        const done = typeof options === 'function' ? options : cb;
        if (this.readyState === WebSocket.OPEN && this.bufferedAmount > this.maxBufferedBytes) {
            this.sendBufferRefusals += 1;
            this.terminate();
            if (done) process.nextTick(done, new Error('WebSocket send buffer exceeds ' + this.maxBufferedBytes + ' bytes'));
            return;
        }
        return super.send(data, options, cb);
    }
}

// Server whose accepted sockets are always CappedWebSocket instances.
class CappedWebSocketServer extends WebSocket.WebSocketServer {
    constructor(options, callback) {
        const chosen = options && options.WebSocket;
        if (chosen && chosen !== CappedWebSocket && !(chosen.prototype instanceof CappedWebSocket)) {
            throw new TypeError('CappedWebSocketServer requires a CappedWebSocket socket class');
        }
        super({ ...options, WebSocket: chosen || CappedWebSocket }, callback);
    }
}

module.exports = { CappedWebSocket, CappedWebSocketServer, DEFAULT_MAX_BUFFERED_BYTES };
