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
 *********************************************************************/

'use strict';

const { expect } = require('chai');
const express = require('express');
const helmet = require('helmet');
const cors = require('cors');
const rateLimit = require('express-rate-limit');
const http = require('http');
const net = require('net');
const { createApp } = require('../../../../src/api/server.js');

function context(logger) {
    return {
        express, helmet, cors, rateLimit, logger,
        hub: {}, hubConfig: { HUB_SNAPSHOT_RESPONSE_DEADLINE_MS: '100' },
        CORS_ORIGIN: '*', HUB_RATE_LIMIT_RPM: 100000, HUB_RATE_LIMIT_EXEMPT_LOCAL: true,
        WRITE_METHODS: new Set(), REORG_WRITE_METHODS: new Set(),
        SENSITIVE_READ_METHODS: new Set(), SENSITIVE_READ_AUTH: false,
        rpcController: {
            getpricesnapshots: () => [{ padding: 'x'.repeat(12 * 1024 * 1024) }]
        }
    };
}

async function listen(app) {
    const server = http.createServer(app);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    return server;
}

function stalledRpc(server) {
    const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getpricesnapshots', params: {} });
    const socket = net.createConnection({ host: '127.0.0.1', port: server.address().port });
    const closed = new Promise(resolve => socket.once('close', resolve));
    socket.once('connect', () => {
        socket.write('POST / HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\n' +
            'Content-Length: ' + Buffer.byteLength(body) + '\r\nConnection: keep-alive\r\n\r\n' + body);
        socket.pause();
    });
    return { socket, closed };
}

async function waitFor(predicate) {
    const deadline = Date.now() + 3000;
    while (!predicate()) {
        if (Date.now() > deadline) throw new Error('condition not reached in time');
        await new Promise(resolve => setTimeout(resolve, 10));
    }
}

describe('JSON-RPC snapshot response deadline', function () {
    this.timeout(10000);

    it('closes a client that does not read a large getpricesnapshots response', async function () {
        let warnings = 0;
        const logger = { info() {}, error() {}, debug() {}, warn() { warnings++; } };
        const server = await listen(createApp(context(logger)).app);
        const stalled = stalledRpc(server);
        try {
            await waitFor(() => warnings === 1);
            stalled.socket.resume();
            await stalled.closed;
            expect(warnings).to.equal(1);
        } finally {
            stalled.socket.destroy();
            await new Promise(resolve => server.close(resolve));
        }
    });
});
