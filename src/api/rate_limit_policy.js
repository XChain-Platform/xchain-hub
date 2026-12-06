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
 **********************************************************************/

'use strict';

// 429s use a JSON-RPC envelope; local exemption keys on resolved req.ip so proxy trust ordering remains intact.
// Bodyless snapshot pages use an isolated budget and are skipped by the general limiter, preventing either
// workload from starving the other without raising the public JSON-RPC ceiling.

const net = require('net');
const { rateLimitKey } = require('./rate_limit_tiers.js');

// -32029 is the JSON-RPC server-defined rate-limit code; clients retry on the
// envelope because proxies can rewrite HTTP status.
const RATE_LIMIT_RPC_ERROR_CODE = -32029;

// The mirror-bootstrap route family (src/api/rest/hub_db_snapshot.js). Mounting the
// second limiter on this prefix and skipping it in the first is what separates the two
// budgets; both halves read it from here so they can never drift apart.
const SNAPSHOT_PATH_PREFIX = '/hub-db/snapshot';

// 600 covers three roughly 32-page mirror bootstraps at a 30s retry cadence (about 192 rpm)
// with headroom, without raising the general JSON-RPC abuse ceiling.
const DEFAULT_SNAPSHOT_RPM = 600;

const PRIVATE_V4 = [
    // [network, prefix length] - the ranges a co-located or same-LAN caller
    // can present. 169.254/16 is here because a docker/podman network without
    // a DHCP lease lands there, and such a caller is as local as any other.
    ['10.0.0.0', 8],
    ['172.16.0.0', 12],
    ['192.168.0.0', 16],
    ['169.254.0.0', 16]
];

function v4ToInt (ip) {
    const parts = ip.split('.');
    if (parts.length !== 4) return null;
    let n = 0;
    for (const part of parts) {
        // No zero-padded octets: inet_aton reads 010 as octal 8, strict parsers reject it,
        // and a spelling the parsers disagree on must not be read as private.
        if (!/^(?:0|[1-9]\d{0,2})$/.test(part)) return null;
        const octet = Number(part);
        if (octet > 255) return null;
        n = (n * 256) + octet;
    }
    return n;
}

/** Normalize IP spellings; unusable values return '' so local detection fails closed. */
function normalizeIp (ip) {
    if (typeof ip !== 'string') return '';
    let out = ip.trim().toLowerCase();
    if (!out) return '';
    const zone = out.indexOf('%');
    if (zone !== -1) out = out.slice(0, zone);
    // ::ffff:127.0.0.1 carries a v4 address. The deprecated IPv4-compatible ::a.b.c.d is
    // deliberately left alone so it falls through to the closed IPv6 branch.
    const mapped = out.match(/^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/);
    if (mapped) return mapped[1];
    return out;
}

/** Invalid addresses must remain non-local so unexpected input cannot bypass the limit. */
function isLocalCaller (ip) {
    const addr = normalizeIp(ip);
    if (!addr) return false;
    if (addr === '::1') return true;
    if (addr === '::') return false;

    const asInt = v4ToInt(addr);
    if (asInt !== null) {
        // 127.0.0.0/8 - loopback is more than the single 127.0.0.1 address.
        if ((asInt >>> 24) === 127) return true;
        for (const [net, bits] of PRIVATE_V4) {
            const netInt = v4ToInt(net);
            const mask = bits === 0 ? 0 : (0xFFFFFFFF << (32 - bits)) >>> 0;
            if (((asInt & mask) >>> 0) === ((netInt & mask) >>> 0)) return true;
        }
        return false;
    }

    // net.isIPv6 rejects every non-address string, so trailing junk after a fc/fd/fe8-feb
    // prefix can no longer ride the prefix test.
    if (net.isIPv6(addr)) {
        // fc00::/7 unique-local (docker's IPv6 bridges live here) and
        // fe80::/10 link-local. Both are unroutable on the public internet.
        const head = parseInt(addr.split(':')[0] || '', 16);
        if (!Number.isFinite(head)) return false;
        if ((head & 0xFE00) === 0xFC00) return true;
        if ((head & 0xFFC0) === 0xFE80) return true;
    }
    return false;
}

/** Local exemptions default on so a co-located indexer can recover over its bridge. */
function parseExemptLocal (raw) {
    if (raw === undefined || raw === null || String(raw).trim() === '') return true;
    const value = String(raw).trim().toLowerCase();
    return !(value === 'false' || value === '0' || value === 'no' || value === 'off');
}

/** Unreadable paths keep the general budget; strip query and fragment before route matching. */
function requestPath (req) {
    const raw = req && (req.originalUrl || req.url);
    if (typeof raw !== 'string') return '';
    const cut = raw.search(/[?#]/);
    return cut === -1 ? raw : raw.slice(0, cut);
}

/** Match a segment boundary so snapshot-lookalike paths keep the general budget. */
function isSnapshotRequest (req) {
    // Express matches routes case-insensitively, so the prefix must too, or a mixed-case
    // path reaches the snapshot limiter and is also charged by the general one.
    const path = requestPath(req).toLowerCase();
    if (!path.startsWith(SNAPSHOT_PATH_PREFIX)) return false;
    const next = path.charAt(SNAPSHOT_PATH_PREFIX.length);
    return next === '' || next === '/';
}

// Only bodyless GET/HEAD page reads receive the snapshot budget; unmatched JSON-RPC paths keep the public tier.
// Limiters run before body parsing, so any Transfer-Encoding or nonzero Content-Length counts as a body.
function isSnapshotPageRead (req) {
    if (!isSnapshotRequest(req)) return false;
    const method = typeof req.method === 'string' ? req.method.toUpperCase() : '';
    if (method !== 'GET' && method !== 'HEAD') return false;
    const headers = req.headers || {};
    if (headers['transfer-encoding'] !== undefined) return false;
    const length = headers['content-length'];
    return length === undefined || String(length).trim() === '0';
}

/** Invalid snapshot limits fall back to a drain-safe default. */
function parseSnapshotRpm (raw) {
    const value = parseInt(raw, 10);
    return Number.isFinite(value) && value > 0 ? value : DEFAULT_SNAPSHOT_RPM;
}

/** Keep the rejection text identical in the JSON response and operator log. */
function rateLimitMessage (facts) {
    return 'hub rate limit exceeded: ' + facts.limit + ' requests per ' +
        Math.round(facts.windowMs / 1000) + 's per IP (' + (facts.env || 'HUB_RATE_LIMIT_RPM') +
        '); retry after ' + facts.retryAfterSeconds + 's';
}

// Echo a legal single-call id only when a caller already parsed the body. Production
// limiters run before parsing and surcharges refuse batches, so wire refusals use null.
function requestId (req) {
    const body = req && req.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
    const id = body.id;
    if (typeof id === 'string' || typeof id === 'number' || id === null) return id === undefined ? null : id;
    return null;
}

// Route-bucket skipPath runs before local exemption so eligible snapshot reads leave the general limiter.
function buildRateLimitOptions (opts) {
    opts = opts || {};
    const windowMs = Number.isFinite(opts.windowMs) && opts.windowMs > 0 ? opts.windowMs : 60 * 1000;
    const limit = Number.isFinite(opts.rpm) && opts.rpm > 0 ? opts.rpm : 100;
    const exemptLocal = opts.exemptLocal === undefined ? true : !!opts.exemptLocal;
    const skipPath = typeof opts.skipPath === 'function' ? opts.skipPath : null;
    const envName = opts.envName || 'HUB_RATE_LIMIT_RPM';
    const jsonRpcEnvelope = opts.jsonRpcEnvelope === undefined ? true : !!opts.jsonRpcEnvelope;
    const onLimited = typeof opts.onLimited === 'function' ? opts.onLimited : null;
    const retryAfterSeconds = Math.max(1, Math.ceil(windowMs / 1000));

    return {
        windowMs,
        limit,
        standardHeaders: true,
        legacyHeaders: false,
        // Every bucket keys on the client's canonical address, the snapshot bucket included,
        // so no limiter built here can fall back to the raw req.ip string.
        keyGenerator: rateLimitKey,
        skip (req) {
            if (skipPath && skipPath(req)) return true;
            return exemptLocal && isLocalCaller(req && req.ip);
        },
        handler (req, res) {
            const facts = {
                limit,
                windowMs,
                retryAfterSeconds,
                policy: 'per-ip',
                env: envName
            };
            const message = rateLimitMessage(facts);
            if (onLimited) {
                try { onLimited(facts, req); } catch { /* telemetry must never break the response */ }
            }
            // Retry-After is set by express-rate-limit itself; re-asserting it
            // here keeps the value the body advertises and the value the header
            // advertises identical even if the middleware's own units change.
            res.setHeader('Retry-After', String(retryAfterSeconds));
            res.status(429).json(jsonRpcEnvelope
                ? { jsonrpc: '2.0', id: requestId(req), error: { code: RATE_LIMIT_RPC_ERROR_CODE, message, data: facts } }
                : { error: message, code: RATE_LIMIT_RPC_ERROR_CODE, data: facts });
        }
    };
}

module.exports = {
    DEFAULT_SNAPSHOT_RPM,
    RATE_LIMIT_RPC_ERROR_CODE,
    SNAPSHOT_PATH_PREFIX,
    buildRateLimitOptions,
    isLocalCaller,
    isSnapshotPageRead,
    isSnapshotRequest,
    normalizeIp,
    parseExemptLocal,
    parseSnapshotRpm,
    rateLimitMessage
};
