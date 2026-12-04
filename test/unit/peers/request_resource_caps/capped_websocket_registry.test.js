/*********************************************************************
 *
 * Copyright © 2025–2026 Dankest, LLC
 * Based on XChain Platform by Dankest, LLC
 *
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * This file is part of XChain Platform. Licensed under the GNU Affero
 * General Public License v3.0 or later; see LICENSE.md.
 *
 ********************************************************************/

'use strict';

const { expect } = require('chai');
const http = require('http');
const net = require('net');
const WebSocket = require('ws');
const { websocketServerFactories } =
    require('../../../../src/peers/request_resource_caps/websocket_server_registry.js');

const FRAME = Buffer.alloc(256 * 1024, 7);

function registeredServers() {
    return Object.entries(websocketServerFactories);
}

function stalledClient(port) {
    const socket = net.connect(port, '127.0.0.1');
    socket.on('error', () => {});
    socket.once('connect', () => {
        socket.write('GET /feed HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n'
            + 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n');
        socket.pause();
    });
    return socket;
}

async function accept(factory) {
    const wss = factory({ WebSocket, config: { P2P_MAX_PAYLOAD: 65536 } });
    const server = http.createServer();
    server.on('upgrade', (req, socket, head) => wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws)));
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const connected = new Promise((resolve) => wss.once('connection', resolve));
    const client = stalledClient(server.address().port);
    const ws = await connected;
    ws.on('error', () => {});
    return { wss, server, client, ws };
}

async function close(ctx) {
    ctx.client.destroy();
    ctx.ws.terminate();
    ctx.wss.close();
    await new Promise((resolve) => ctx.server.close(resolve));
}

describe('registered WebSocket server resource ceilings', function () {
    this.timeout(20000);

    it('terminates a stalled reader through every production server factory', async function () {
        const types = registeredServers();
        expect(types.map(([name]) => name)).to.not.be.empty;
        for (const [name, factory] of types) {
            const ctx = await accept(factory);
            try {
                for (let i = 0; i < 200 && ctx.ws.readyState === WebSocket.OPEN; i += 1) {
                    Reflect.apply(ctx.ws.send, ctx.ws, [FRAME]);
                    if (i % 8 === 0) await new Promise((resolve) => setImmediate(resolve));
                }
                expect(ctx.ws.readyState, name).to.not.equal(WebSocket.OPEN);
                expect(ctx.ws.sendBufferRefusals, name).to.equal(1);
            } finally {
                await close(ctx);
            }
        }
    });
});
