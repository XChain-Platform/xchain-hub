'use strict';

// Copyright © 2025-2026 Dankest, LLC
// Based on XChain Platform by Dankest, LLC - https://dankest.llc
//
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// This file is part of XChain Platform. Licensed under the GNU Affero
// General Public License v3.0 or later; see LICENSE.md. A commercial
// license (without AGPL source-disclosure terms) is available -
// contact legal@dankest.llc.

const sinon      = require('sinon');
const { expect } = require('chai');
const proxyquire = require('proxyquire');

function makeDb() {
    const connection = { query: sinon.stub(), release: sinon.stub(), end: sinon.stub() };
    const pool = { getConnection: sinon.stub().resolves(connection), end: sinon.stub() };
    const logger = { debug: sinon.stub(), info: sinon.stub(), warn: sinon.stub(), error: sinon.stub() };
    const Database = proxyquire('../../../../src/db', {
        mariadb: { createPool: sinon.stub().returns(pool) },
        '../observability': { getLogger: () => logger }
    });
    const db = new Database('127.0.0.1', 3306, 'test_db', 'user', 'pass');
    sinon.stub(db, 'sleep').resolves();
    return { connection, db, logger, pool };
}

async function retryOnce(error) {
    const state = makeDb();
    state.pool.getConnection.onFirstCall().rejects(error).onSecondCall().resolves(state.connection);
    await state.db.getConnection();
    return state.logger.info.firstCall.args[0];
}

async function terminalError(error, threshold) {
    const state = makeDb();
    state.db.circuitThreshold = threshold;
    state.pool.getConnection.rejects(error);
    try {
        await state.db.getConnection();
        expect.fail('getConnection should throw');
    } catch (caught) {
        return caught;
    }
}

function registerRetryLogTests() {
    it('names a saturated pool timeout in the retry line', async function () {
        const error = {
            code: 'ER_GET_CONNECTION_TIMEOUT',
            sqlMessage: 'pool timeout: failed to retrieve a connection from pool'
        };
        const line = await retryOnce(error);
        expect(line).to.match(/^MariaDB pool saturated\. Retrying in/);
        expect(line).to.include('ER_GET_CONNECTION_TIMEOUT');
        expect(line).to.include(error.sqlMessage);
    });

    it('names a refused connection in the retry line', async function () {
        const error = { code: 'ECONNREFUSED', message: 'connect ECONNREFUSED 127.0.0.1:3306' };
        const line = await retryOnce(error);
        expect(line).to.match(/^Can't connect to MariaDB\. Retrying in/);
        expect(line).to.include('ECONNREFUSED');
        expect(line).to.include(error.message);
    });

    it('keeps reworded driver text visible when saturation classification changes', async function () {
        const error = {
            code: 'ER_GET_CONNECTION_TIMEOUT',
            sqlMessage: 'acquire queue expired before a connection became available'
        };
        const line = await retryOnce(error);
        expect(line).to.match(/^Can't connect to MariaDB\. Retrying in/);
        expect(line).to.include(error.sqlMessage);
    });

    it('renders a CR/LF driver message on one retry-log line', async function () {
        const line = await retryOnce({ code: 'E_SOCKET', message: 'first line\r\nsecond line' });
        expect(line).to.include('last error: E_SOCKET first line  second line');
        expect(line).to.not.match(/[\r\n]/);
    });

    it('redacts password values and DSNs from the retry line', async function () {
        const message = 'Access denied; password=hunter2; mariadb://worker:hunter2@db.internal/hub';
        const line = await retryOnce({ code: 'ER_ACCESS_DENIED_ERROR', message });
        expect(line).to.include('last error: ER_ACCESS_DENIED_ERROR Access denied');
        expect(line).to.not.include('hunter2');
        expect(line).to.not.include('mariadb://');
    });
}

function registerTerminalErrorTests() {
    it('ends the circuit-breaker error with the driver details', async function () {
        const error = { code: 'ECONNRESET', message: 'socket closed during handshake' };
        const caught = await terminalError(error, 1);
        expect(caught.message).to.equal(
            'Circuit breaker opened after 1 consecutive failures; last error: ECONNRESET socket closed during handshake'
        );
    });

    it('ends the max-attempts error with a 200-character single-line message', async function () {
        const longMessage = 'first line\r\n' + 'x'.repeat(220) + 'tail';
        const caught = await terminalError({ errno: 45029, message: longMessage }, 1000);
        const detail = caught.message.split('last error: ')[1];
        const renderedMessage = detail.slice(String(45029).length + 1);
        expect(caught.message).to.match(/^Could not connect to MariaDB after 30 attempts; last error: 45029 /);
        expect(renderedMessage).to.have.length(200);
        expect(renderedMessage).to.not.match(/[\r\n]/);
        expect(renderedMessage).to.equal(longMessage.replace(/[\r\n]/g, ' ').slice(0, 200));
    });
}

function registerFallbackTests() {
    it('tolerates a non-Error throw without inventing connection fields', async function () {
        const state = makeDb();
        const rejection = 'driver stopped';
        state.pool.getConnection.onFirstCall().callsFake(async () => { throw rejection; })
            .onSecondCall().resolves(state.connection);
        await state.db.getConnection();
        const line = state.logger.info.firstCall.args[0];
        expect(line).to.include('last error: UNKNOWN driver stopped');
        expect(line).to.not.include('127.0.0.1');
        expect(line).to.not.include('test_db');
    });

    it('tolerates a driver error with no message', async function () {
        const line = await retryOnce({ code: 'E_NO_MESSAGE' });
        expect(line).to.match(/; last error: E_NO_MESSAGE$/);
    });
}

describe('database pool retry error details', function () {
    afterEach(function () {
        sinon.restore();
    });

    registerRetryLogTests();
    registerTerminalErrorTests();
    registerFallbackTests();
});
