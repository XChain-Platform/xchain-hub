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
 * Resource ceilings on the WebSocket servers the hub actually starts. Each
 * entry of the server factory registry is matched to the production start
 * path that owns it (startServer for the hub DB feed, PeerManager.start for
 * gossip); a registry entry with no owner here fails the first case. Each
 * owner is started for real, and the socket it accepts over a real upgrade
 * must terminate a peer that stops reading and refuse an inbound frame that
 * declares more than 16 MiB, whatever server the owner builds.
 *
 ********************************************************************/

'use strict';

const { expect } = require('chai');
const http = require('http');
const net = require('net');
const WebSocket = require('ws');
const { waitUntil } = require('../../../helpers/waitUntil.js');
const { websocketServerFactories } =
    require('../../../../src/peers/request_resource_caps/websocket_server_registry.js');
const { startServer } = require('../../../../src/api/server.js');
const PeerManager = require('../../../../src/peers/manager.js');

const FRAME = Buffer.alloc(256 * 1024, 7);
const INBOUND_CEILING = 16 * 1024 * 1024;
const SILENT = { info() {}, warn() {}, error() {}, debug() {} };

async function freePort() {
    const probe = net.createServer();
    await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve));
    const { port } = probe.address();
    await new Promise((resolve) => probe.close(resolve));
    return port;
}

// Starts the API listener through startServer and answers each accepted feed socket.
async function hubDbOwner() {
    const port = await freePort();
    const before = new Set(process.listeners('SIGTERM').concat(process.listeners('SIGINT')));
    let server = null;
    const accepted = [];
    const ctx = {
        hub: { hubDbBroadcaster: { subscribers: new Set(), addSubscriber: async (ws) => { accepted.push(ws); } } },
        http: { createServer: (app) => { server = http.createServer(app); return server; } },
        WebSocket, logger: SILENT, HUB_PORT: port, HUB_HOST: '127.0.0.1',
        HUB_DB_KEEPALIVE_INTERVAL: 600000, TELEMETRY_ENABLED: false, hubConfig: {}
    };
    startServer((req, res) => res.end(), ctx, null);
    await new Promise((resolve) => (server.listening ? resolve() : server.once('listening', resolve)));
    return {
        port, path: '/hub-db/subscribe', accepted,
        async stop() {
            for (const signal of ['SIGTERM', 'SIGINT']) {
                for (const fn of process.listeners(signal)) if (!before.has(fn)) process.removeListener(signal, fn);
            }
            server.closeAllConnections();
            await new Promise((resolve) => server.close(resolve));
        }
    };
}

// Starts the gossip listener through PeerManager.start and records each inbound socket.
async function gossipOwner() {
    const port = await freePort();
    const pm = new PeerManager({
        P2P_VALIDATOR_ADDR: 'ws://hub:10001', P2P_PORT: port, P2P_HOST: '127.0.0.1',
        REQUIRE_SIGNATURES: false, P2P_HEARTBEAT_INTERVAL: 600000, P2P_RECONNECT_BASE: 60000,
        P2P_MSG_DEDUP_TTL: 60000
    }, {});
    await pm.start();
    const accepted = [];
    pm.wss.on('connection', (ws) => accepted.push(ws));
    return { port, path: '/', accepted, stop: () => pm.stop() };
}

const OWNERS = { hubDbSubscriber: hubDbOwner, gossip: gossipOwner };

function upgrade(port, path) {
    const socket = net.connect(port, '127.0.0.1');
    socket.on('error', () => {});
    socket.once('connect', () => {
        socket.write('GET ' + path + ' HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n'
            + 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n');
    });
    return socket;
}

async function acceptedSocket(owner, socket) {
    await waitUntil(() => owner.accepted.length > 0, { timeoutMs: 2000, label: 'owner accepted the upgrade' }).catch(() => {});
    expect(owner.accepted, 'owner accepted the upgrade').to.have.length.at.least(1);
    const ws = owner.accepted.shift();
    ws.on('error', () => {});
    return { ws, socket };
}

// A masked binary frame header that declares one byte more than the ceiling.
function oversizeHeader() {
    const header = Buffer.alloc(14);
    header[0] = 0x82;
    header[1] = 0x80 | 127;
    header.writeBigUInt64BE(BigInt(INBOUND_CEILING + 1), 2);
    return header;
}

async function stalledReaderIsTerminated(owner, name) {
    const socket = upgrade(owner.port, owner.path);
    socket.once('data', () => socket.pause());
    const { ws } = await acceptedSocket(owner, socket);
    let sent = 0;
    const closedUnderBackpressure = () => {
        for (let i = 0; i < 8 && sent < 200 && ws.readyState === WebSocket.OPEN; i += 1, sent += 1) Reflect.apply(ws.send, ws, [FRAME]);
        return ws.readyState !== WebSocket.OPEN;
    };
    await waitUntil(closedUnderBackpressure, { timeoutMs: 5000, intervalMs: 0, label: name + ' closing a stalled reader' }).catch(() => {});
    socket.destroy();
    expect(ws.readyState, name + ' kept a stalled reader open').to.not.equal(WebSocket.OPEN);
}

async function oversizeFrameIsRefused(owner, name) {
    const socket = upgrade(owner.port, owner.path);
    const { ws } = await acceptedSocket(owner, socket);
    let code = 'accepted';
    ws.once('error', (err) => { code = err && err.code; });
    socket.write(oversizeHeader());
    await waitUntil(() => code !== 'accepted', { timeoutMs: 1500, label: name + ' refusing an oversize frame' }).catch(() => {});
    socket.destroy();
    ws.terminate();
    expect(code, name + ' accepted a frame over ' + INBOUND_CEILING + ' bytes').to.equal('WS_ERR_UNSUPPORTED_MESSAGE_LENGTH');
}

describe('hub production WebSocket owners enforce resource ceilings', function () {
    this.timeout(30000);

    it('drives a production owner for every registered server factory', function () {
        expect(Object.keys(OWNERS).sort()).to.deep.equal(Object.keys(websocketServerFactories).sort());
    });

    for (const [name, start] of Object.entries(OWNERS)) {
        it(name + ' owner terminates a stalled reader and refuses an oversize frame', async function () {
            const owner = await start();
            try {
                await stalledReaderIsTerminated(owner, name);
                await oversizeFrameIsRefused(owner, name);
            } finally {
                await owner.stop();
            }
        });
    }
});
