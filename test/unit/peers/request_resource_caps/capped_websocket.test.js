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
const { CappedWebSocket, CappedWebSocketServer } = require('../../../../src/peers/capped_websocket.js');

const FRAME = Buffer.alloc(256 * 1024, 7);

// Complete a WebSocket handshake over raw TCP and then never read again.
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

async function acceptStalled(wss) {
    const server = http.createServer();
    server.on('upgrade', (req, socket, head) => wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws)));
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const accepted = new Promise((resolve) => wss.once('connection', resolve));
    const client = stalledClient(server.address().port);
    const ws = await accepted;
    ws.on('error', () => {});
    return { ws, client, server };
}

// Push frames through an indirect call shape until the socket stops being open.
async function flood(ws, frames) {
    let peak = 0;
    for (let i = 0; i < frames && ws.readyState === WebSocket.OPEN; i += 1) {
        Reflect.apply(ws.send, ws, [FRAME]);
        peak = Math.max(peak, ws.bufferedAmount);
        if (i % 16 === 0) await new Promise((resolve) => setImmediate(resolve));
    }
    return peak;
}

async function teardown(ctx) {
    ctx.client.destroy();
    ctx.ws.terminate();
    await new Promise((resolve) => ctx.server.close(resolve));
}

describe('capped WebSocket send buffer', function () {
    this.timeout(20000);

    it('terminates a non-reading peer instead of buffering past the ceiling', async function () {
        const ceiling = 1024 * 1024;
        const wss = new WebSocket.Server({ noServer: true, WebSocket: CappedWebSocket, maxBufferedBytes: ceiling });
        const ctx = await acceptStalled(wss);
        try {
            expect(ctx.ws).to.be.instanceOf(CappedWebSocket);
            const peak = await flood(ctx.ws, 400);
            expect(peak).to.be.at.most(ceiling + FRAME.length * 2);
            expect(ctx.ws.sendBufferRefusals).to.equal(1);
            expect(ctx.ws.readyState).to.not.equal(WebSocket.OPEN);
        } finally {
            await teardown(ctx);
        }
    });

    it('control: a plain ws socket keeps buffering for the same peer', async function () {
        const wss = new WebSocket.Server({ noServer: true });
        const ctx = await acceptStalled(wss);
        try {
            const peak = await flood(ctx.ws, 40);
            expect(peak).to.be.above(2 * 1024 * 1024);
            expect(ctx.ws.readyState).to.equal(WebSocket.OPEN);
        } finally {
            await teardown(ctx);
        }
    });

    it('reports the refusal to a send callback', async function () {
        const wss = new CappedWebSocketServer({ noServer: true, maxBufferedBytes: 64 * 1024 });
        const ctx = await acceptStalled(wss);
        try {
            for (let i = 0; i < 400 && ctx.ws.bufferedAmount <= ctx.ws.maxBufferedBytes; i += 1) {
                ctx.ws.send(FRAME);
                if (i % 16 === 0) await new Promise((resolve) => setImmediate(resolve));
            }
            expect(ctx.ws.readyState).to.equal(WebSocket.OPEN);
            const err = await new Promise((resolve) => ctx.ws.send(FRAME, resolve));
            expect(err && err.message).to.match(/send buffer exceeds 65536 bytes/);
            expect(ctx.ws.sendBufferRefusals).to.equal(1);
        } finally {
            await teardown(ctx);
        }
    });

    it('refuses a server whose socket class bypasses the ceiling', function () {
        expect(() => new CappedWebSocketServer({ noServer: true, WebSocket })).to.throw(TypeError);
    });
});
