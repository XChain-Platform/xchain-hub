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

const { RATE_LIMIT_RPC_ERROR_CODE } = require('../rate_limit_policy');
const {
    resolveRestSnapshotCap,
    resolveRestSnapshotResponseDeadlineMs
} = require('../snapshot_read_caps');

const SNAPSHOT_BUSY_RETRY_AFTER_S = 1;
const SNAPSHOT_GATE_STATE = Symbol('snapshotGateState');

function armSnapshotResponseDeadline(req, res, deadlineMs, logger) {
    let timer = null;
    let stopped = false;
    const stop = () => {
        stopped = true;
        if (timer) clearTimeout(timer);
    };
    const writeHead = res.writeHead;
    res.writeHead = function(...args) {
        if (!timer && !stopped) {
            timer = setTimeout(() => {
                if (logger && typeof logger.warn === 'function')
                    logger.warn('Snapshot response deadline exceeded for ' + req.path + ' from ' + req.ip);
                res.destroy();
            }, deadlineMs);
            if (typeof timer.unref === 'function') timer.unref();
        }
        return writeHead.apply(this, args);
    };
    return stop;
}

function isSnapshotRpcRequest(body) {
    const calls = Array.isArray(body) ? body : [body];
    return calls.some(call => call && typeof call === 'object' &&
        (call.method === 'getpricesnapshots' || call.method === 'getoracleroundpresence'));
}

// Bound unread JSON-RPC snapshot output after the database work has completed.
function mountRpcSnapshotResponseDeadline(app, { hubConfig, logger }) {
    const deadlineMs = resolveRestSnapshotResponseDeadlineMs(hubConfig);
    app.use((req, res, next) => {
        if (!isSnapshotRpcRequest(req.body)) return next();
        const stop = armSnapshotResponseDeadline(req, res, deadlineMs, logger);
        res.on('finish', stop).on('close', stop);
        next();
    });
}

// Bound both pooled snapshot reads and the response time a client can hold after
// the query completes. Hold admission until the response and route work both end.
function mountSnapshotConcurrencyGate(app, { hubConfig, logger }) {
    const cap = resolveRestSnapshotCap(hubConfig);
    const deadlineMs = resolveRestSnapshotResponseDeadlineMs(hubConfig);
    let inFlight = 0;
    app.use('/hub-db/snapshot', (req, res, next) => {
        if (inFlight >= cap) {
            res.setHeader('Retry-After', String(SNAPSHOT_BUSY_RETRY_AFTER_S));
            return res.status(429).json({ error: 'snapshot reads at capacity', code: RATE_LIMIT_RPC_ERROR_CODE,
                data: { limit: cap, policy: 'global-inflight', retryAfterSeconds: SNAPSHOT_BUSY_RETRY_AFTER_S } });
        }
        let released = false;
        inFlight++;
        const stopDeadline = armSnapshotResponseDeadline(req, res, deadlineMs, logger);
        const state = {
            handlerStarted: false,
            handlerSettled: false,
            responseEnded: false,
        };
        const releaseIfSettled = () => {
            if (released) return;
            if (!state.responseEnded || (state.handlerStarted && !state.handlerSettled)) return;
            released = true;
            inFlight--;
        };
        state.responseEndedNow = () => {
            state.responseEnded = true;
            stopDeadline();
            releaseIfSettled();
        };
        state.handlerSettledNow = () => {
            state.handlerSettled = true;
            releaseIfSettled();
        };
        res[SNAPSHOT_GATE_STATE] = state;
        res.on('finish', state.responseEndedNow).on('close', state.responseEndedNow);
        next();
    });
}

function snapshotGet(app, path, handler) {
    app.get(path, async (req, res, next) => {
        const state = res[SNAPSHOT_GATE_STATE];
        if (state) {
            state.handlerStarted = true;
            state.handlerSettled = false;
        }
        try {
            return await handler(req, res, next);
        } finally {
            if (state) state.handlerSettledNow();
        }
    });
}

module.exports = { mountSnapshotConcurrencyGate, mountRpcSnapshotResponseDeadline, snapshotGet };
