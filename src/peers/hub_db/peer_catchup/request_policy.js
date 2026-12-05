'use strict';

// Copyright © 2025-2026 Dankest, LLC
// SPDX-License-Identifier: AGPL-3.0-or-later

const { peerFeedUrl, requestJson, RESPONSE_TOO_LARGE } = require('../peer_feed_http.js');

const CONNECT_FAILURE_CODES = new Set([
    'ECONNREFUSED', 'ECONNRESET', 'EHOSTUNREACH', 'ENETUNREACH', 'ENOTFOUND',
    'EAI_AGAIN', 'ETIMEDOUT', 'CATCHUP_CONNECT_FAILED'
]);

function catchupFailureReason(error) {
    if (error && Number.isInteger(error.statusCode)) return 'http_' + error.statusCode;
    if (error && error.code === 'CATCHUP_DESTINATION_BLOCKED') return 'destination_blocked';
    if (error && error.code === 'CATCHUP_TIMEOUT') return 'timeout';
    if (error && error.code === 'CATCHUP_INVALID_JSON') return 'invalid_json';
    if (error && error.code === 'CATCHUP_INVALID_PAGE') return 'invalid_page';
    if (error && error.code === 'CATCHUP_SCHEMA_MISMATCH') return 'schema_mismatch';
    if (error && error.code === RESPONSE_TOO_LARGE) return 'too_large';
    if (error && CONNECT_FAILURE_CODES.has(error.code)) return 'connect_failed';
    return 'failed';
}

function catchupError(message, code) {
    const error = new Error(message);
    error.code = code;
    return error;
}

function fetchPage(catchup, peer, table, cursor, limit) {
    const trusted = catchup.trustedFeedUrls.has(peer);
    return requestJson(peerFeedUrl(peer, table, cursor, limit), trusted ? catchup.feedKey : '',
        catchup.requestTimeoutMs, {
            guardDestination: !trusted && catchup.network.toLowerCase() !== 'regtest',
            sendKey: trusted
        });
}

module.exports = { catchupFailureReason, catchupError, fetchPage };
