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
 * XChain Hub - Attestation Provider: http_get
 *
 * Implements the External Attestation Framework provider interface for
 * plain HTTPS GET requests. Used as the v1 built-in provider to exercise
 * the full attestation pipeline (request -> fetch -> consensus -> publish).
 *
 * Provider interface (mirrored by all providers; see providers/README):
 *   fetch(payload, options)  -> Promise<{ body: Buffer, meta: string }>
 *   agree(proposals)         -> { body, meta } | null
 *   healthCheck()            -> Promise<{ ok, status?, error? }>
 *
 ********************************************************************/

const https  = require('https');
const crypto = require('crypto');
const dns    = require('dns');
const net    = require('net');
const { URL } = require('url');
const hubConfig = require('../config');
const { getLogger } = require('../observability');
const logger = getLogger();

const USER_AGENT = 'XChain-Attestation/1.0';

// SSRF guard
//
// The payload URL comes verbatim from an on-chain ATTEST v0 request that any
// contract author can emit, and every responsible validator executes the GET
// from inside its own network, co-resident with the hub DB, coin nodes and
// other services. Without a filter the attestation fleet doubles as an
// internal port-scanner and data exfiltrator (cloud metadata endpoints over
// TLS, internal HTTPS services), with the 32KB response gossiped and, on
// quorum, published on-chain.
//
// Guard: the hostname is resolved ONCE, every resolved address must be
// public, and the actual connection is pinned to a validated address via a
// custom `lookup`, so a rebinding DNS answer cannot swap in a private target
// between check and connect. IP-literal hosts are checked directly.
//
// ATTESTATION_HTTP_GET_ALLOW_PRIVATE=1 disables the guard for environments
// that attest local endpoints, and is NETWORK-GATED: honored only when the
// hub's network is regtest, set-but-IGNORED and warned anywhere else, with an
// unset network failing closed. The gate is code rather than prose because one
// stray env var on a mainnet or testnet validator would otherwise turn the
// attestation fleet into an internal port scanner and make that hub fetch a
// URL its peers structurally cannot reach, diverging the round. Same shape as
// the platform's other regtest-only seams (OracleConsensus
// ORACLE_ALLOW_UNVERIFIED_PAIRS, XChainHub.oracleMaxAgeSeconds).
//
// The network comes from `options.network` first (AttestationRound passes the
// hub's api.js-validated HUB_NETWORK; the e2e harness runs several hubs in one
// process off in-memory p2pConfig, where no per-hub env var exists), falling
// back to process.env.HUB_NETWORK for a single-hub container.

// Latched so the ignored-hatch warning prints once per process: fetch runs per
// attestation request, and a per-request line would bury the log.
let warnedHatchIgnored = false;

// True when `addr` (an IPv4/IPv6 string) is loopback, private, link-local,
// CGNAT, multicast or otherwise non-public.
function isForbiddenAddress(addr) {
    let ip = String(addr).toLowerCase();
    // IPv4-mapped IPv6 (::ffff:a.b.c.d): check the embedded IPv4. A mapped
    // form whose remainder isn't parseable IPv4 is refused outright.
    if (ip.startsWith('::ffff:')) {
        const rest = ip.slice(7);
        if (net.isIPv4(rest)) ip = rest;
        else return true;
    }
    if (net.isIPv4(ip)) {
        const o = ip.split('.').map(Number);
        if (o[0] === 0)   return true;                            // 0.0.0.0/8 ("this" network)
        if (o[0] === 10)  return true;                            // 10/8 private
        if (o[0] === 100 && o[1] >= 64 && o[1] <= 127) return true; // 100.64/10 CGNAT
        if (o[0] === 127) return true;                            // loopback
        if (o[0] === 169 && o[1] === 254) return true;            // link-local + cloud metadata
        if (o[0] === 172 && o[1] >= 16 && o[1] <= 31) return true; // 172.16/12 private
        if (o[0] === 192 && o[1] === 0 && o[2] === 0) return true; // 192.0.0.0/24 IETF reserved
        if (o[0] === 192 && o[1] === 168) return true;            // 192.168/16 private
        if (o[0] === 198 && (o[1] === 18 || o[1] === 19)) return true; // 198.18/15 benchmarking
        if (o[0] >= 224) return true;                             // multicast/reserved/broadcast
        return false;
    }
    if (net.isIPv6(ip)) {
        if (ip === '::' || ip === '::1') return true;             // unspecified / loopback
        // Any ::-prefixed address is IPv4-compatible (::a.b.c.d) or another embedded
        // form that reached here without a valid PUBLIC IPv4 (public v4-mapped is
        // rewritten to dotted IPv4 above and handled by the v4 branch). None are global
        // unicast (2000::/3), and ::a.b.c.d can smuggle an internal v4 on a host that
        // routes it, so fail closed.
        if (ip.startsWith('::')) return true;
        // NAT64 (64:ff9b::/96 well-known + 64:ff9b:1::/48 local-use, RFC 6052/8215) also
        // embeds an IPv4 in the low bits; on a host with a NAT64 gateway that reaches the
        // private target the range checks below would miss it.
        if (ip.startsWith('64:ff9b:')) return true;
        // 6to4 and Teredo also carry IPv4 targets that tunnel-capable hosts may route.
        if (ip.startsWith('2002:')) return true;
        if (/^2001:0{0,4}:/.test(ip)) return true;
        if (/^f[cd]/.test(ip))   return true;                     // fc00::/7 unique-local
        if (/^fe[89ab]/.test(ip)) return true;                    // fe80::/10 link-local
        if (/^ff/.test(ip))      return true;                     // multicast
        return false;
    }
    return true; // unparseable: fail closed
}

// Resolves `hostname` (brackets already stripped) to the address the request
// will be pinned to. Throws when the host is, or resolves to, a non-public
// address. Returns { address, family }.
async function resolvePinnedAddress(hostname) {
    const literal = net.isIP(hostname);
    if (literal) {
        if (isForbiddenAddress(hostname))
            throw new Error('http_get: refusing non-public address ' + hostname + ' (SSRF guard)');
        return { address: hostname, family: literal };
    }
    let results;
    try {
        results = await dns.promises.lookup(hostname, { all: true, verbatim: true });
    } catch (e) {
        throw new Error('http_get: DNS lookup failed for ' + hostname + ': ' + (e.code || e.message));
    }
    if (!results || results.length === 0)
        throw new Error('http_get: DNS lookup returned no addresses for ' + hostname);
    // ANY non-public answer rejects the whole request: a resolver an attacker
    // controls can mix public and private answers and hope for the bad pick.
    for (const r of results) {
        if (isForbiddenAddress(r.address))
            throw new Error('http_get: ' + hostname + ' resolves to non-public address ' + r.address + ' (SSRF guard)');
    }
    return { address: results[0].address, family: results[0].family };
}

// `lookup` implementation pinning the connection to the pre-validated address.
function pinnedLookup(pinned) {
    return (host, opts, cb) => {
        if (typeof opts === 'function') { cb = opts; opts = {}; }
        if (opts && opts.all) cb(null, [{ address: pinned.address, family: pinned.family }]);
        else cb(null, pinned.address, pinned.family);
    };
}

exports.isForbiddenAddress = isForbiddenAddress;
exports.resolvePinnedAddress = resolvePinnedAddress;
exports.pinnedLookup = pinnedLookup;

// Parses `payload` as an https URL. Throws on a non-string, an unparseable URL or
// any other scheme.
function parseHttpsUrl(payload) {
    if (!payload || typeof payload !== 'string')
        throw new Error('http_get: payload must be a string URL');

    let url;
    try { url = new URL(payload); }
    catch (_) { throw new Error('http_get: invalid URL'); }
    if (url.protocol !== 'https:')
        throw new Error('http_get: only https:// URLs allowed');
    return url;
}

// True when the ATTESTATION_HTTP_GET_ALLOW_PRIVATE hatch applies to this request,
// which is only on regtest. Synchronous on purpose, so a hatched request is still
// issued inside the fetch call itself, before any await.
function isPrivateHatchHonored(options) {
    // Escape hatch, network-gated (see the header). Off regtest the hatch is
    // dropped and the full guard runs: the literal check, the resolve-once
    // rejection of any non-public answer, and the pinned `lookup` in issueGet.
    const hatchSet = hubConfig.ATTESTATION_HTTP_GET_ALLOW_PRIVATE === '1';
    const network  = String(options.network || hubConfig.HUB_NETWORK || '').toLowerCase();
    if (hatchSet && network !== 'regtest' && !warnedHatchIgnored) {
        warnedHatchIgnored = true;
        logger.warn('WARNING: ATTESTATION_HTTP_GET_ALLOW_PRIVATE=1 is set but IGNORED on ' +
            (network || '<unset>') + '; the http_get SSRF guard stays active. This hatch is ' +
            'honored only on regtest, where attesting a local endpoint is the point.');
    }
    return hatchSet && network === 'regtest';
}

// Buffers one response up to `maxBytes`, destroying the request past the cap, and
// settles with { body, meta } on end.
function collectResponse(res, req, maxBytes, safeResolve, safeReject) {
    // No automatic redirects: a 3xx terminates with the body as-is so callers
    // can decide policy. byte_equality is stricter without redirect chaos.
    let chunks = [];
    let total  = 0;
    res.on('data', (chunk) => {
        total += chunk.length;
        if (total > maxBytes) {
            req.destroy();
            safeReject(new Error('http_get: response exceeds maxResponseBytes (' + maxBytes + ')'));
            return;
        }
        chunks.push(chunk);
    });
    // meta = the HTTP status code, and it is INTENTIONALLY part of the
    // agreement key (agree() groups on SHA256(body || meta)): a contract
    // attesting a URL agrees on what the server actually said, status
    // included, so a 200 body and a 500/404 body never collide. The
    // tradeoff is that an endpoint returning different statuses to
    // different validators (caching 200/304, rate-limit 429/503,
    // load-balanced backends) fails to reach quorum and the request
    // expires rather than surfacing a retryable error. This is by design;
    // callers must point http_get at a byte-and-status-stable endpoint
    // (see xchain-documentation protocol/providers/README.md).
    res.on('end',   () => safeResolve({ body: Buffer.concat(chunks), meta: String(res.statusCode) }));
    res.on('error', (e) => safeReject(new Error('http_get: response error: ' + e.message)));
}

// Issues the GET, pinned to `pinned` when it is set, and settles exactly once:
// with the response, or with an Error on overflow, transport failure or timeout.
function issueGet(url, pinned, maxBytes, timeoutMs) {
    return new Promise((resolve, reject) => {
        let settled = false;
        let safeReject = (e) => { if (!settled) { settled = true; reject(e); } };
        let safeResolve = (v) => { if (!settled) { settled = true; resolve(v); } };

        let req = https.request({
            method:   'GET',
            hostname: url.hostname,
            port:     url.port || 443,
            path:     url.pathname + url.search,
            headers:  { 'User-Agent': USER_AGENT, 'Accept': '*/*' },
            timeout:  timeoutMs,
            // Pin the socket to the address validated above (TLS SNI and the
            // Host header still use the hostname). Undefined only when the
            // regtest-gated ATTESTATION_HTTP_GET_ALLOW_PRIVATE hatch applied.
            lookup:   pinned ? pinnedLookup(pinned) : undefined
        }, (res) => collectResponse(res, req, maxBytes, safeResolve, safeReject));
        req.on('error',   (e) => safeReject(new Error('http_get: request error: ' + e.message)));
        req.on('timeout', ()  => { req.destroy(); safeReject(new Error('http_get: timeout after ' + timeoutMs + 'ms')); });
        // Node's https `timeout` option arms an IDLE-socket timer only: it
        // resets on every byte received, so a slow-drip endpoint can hold the
        // request open past the intended budget. Arm a hard wall-clock
        // deadline alongside it so timeoutMs is a TOTAL request budget.
        let deadlineTimer = setTimeout(() => {
            req.destroy();
            safeReject(new Error('http_get: timeout after ' + timeoutMs + 'ms (wall-clock deadline)'));
        }, timeoutMs);
        if (deadlineTimer.unref) deadlineTimer.unref();
        req.once('close', () => clearTimeout(deadlineTimer));
        req.end();
    });
}

// Issue a GET against `url`. https only, no redirects, no cookies, fixed UA,
// configurable timeout and body cap. Returns { body: Buffer, meta: '<status>' }.
exports.fetch = async (payload, options) => {
    options       = options || {};
    let maxBytes  = Number(options.maxResponseBytes) || 32768;
    let timeoutMs = Number(options.timeoutMs)        || 10000;

    const url = parseHttpsUrl(payload);

    // WHATWG URL keeps brackets on IPv6 literals; strip for net/dns use.
    const bareHost = url.hostname.replace(/^\[|\]$/g, '');
    const pinned = isPrivateHatchHonored(options)
        ? null
        : await resolvePinnedAddress(bareHost);

    return await issueGet(url, pinned, maxBytes, timeoutMs);
};

// byte_equality consensus: group proposals by SHA256(body || meta), return the
// majority group if it meets a simple-majority quorum ceil((N+1)/2) over the
// proposal count (1-of-1, 2-of-3, 3-of-5). Returns null when no group reaches
// quorum. A plain majority is used rather than the BFT 2f+1 form because the
// latter degenerates to quorum=1 at N=3, which would let a single divergent
// (stale or adversarial) body become canonical with no agreement at all.
//
// NOTE: agree() returns a winner body when the simple-majority quorum is met,
// but finalization of a byte_equality round also requires max(quorum, redundancy)
// winner-matching signatures (see AttestationConsensus.checkCommitQuorum). A
// follower only re-signs on byte-identical body match (AttestationConsensus.coSignByteEqualWinner).
// So when redundancy=3, effective finalization requires 3-of-3 byte-identical
// signatures, not the 2-of-3 majority this function's quorum check alone suggests.
// Rounds that cannot collect enough matching signatures expire rather than
// finalize incorrectly. Do NOT relax the AttestationConsensus signature floor
// without a coordinated consensus-breaking fleet deploy.
exports.agree = (proposals, options) => {
    if (!Array.isArray(proposals) || proposals.length === 0) return null;

    let groups = new Map();  // contentHash -> { count, body, meta }
    for (let p of proposals) {
        if (!p || !Buffer.isBuffer(p.body)) continue;
        // Domain-separate the grouping key so no byte can shift across the
        // body/meta boundary. The prior form `sha256(body || '|' || meta)`
        // used a single unframed delimiter, so distinct pairs collided
        // whenever bytes moved across it: body="A|",meta="B" hashed identically
        // to body="A",meta="|B". Since PROPOSE `meta` is an attacker-chosen
        // wire string (AttestationConsensus.handlePropose, sender-sig-verified only), a
        // Byzantine proposer could craft a collision that inflated an honest
        // group's count, manufacturing a quorum winner where agree() should
        // return null and driving honest divergent proposals into the
        // slash-candidate path. Hash each field separately (mirroring how the
        // canonical signing string binds sha256(body) apart from meta): a
        // byte shift now changes both per-field digests, so no collision.
        // This key is a purely local tally artifact (never on the wire); honest
        // distinct (body, meta) pairs group identically under old and new forms,
        // so the change is safe to deploy per-node.
        let bodyHash = crypto.createHash('sha256').update(p.body).digest();
        let metaHash = crypto.createHash('sha256').update(String(p.meta || '')).digest();
        let h = crypto.createHash('sha256')
            .update(bodyHash)
            .update(metaHash)
            .digest('hex');
        let g = groups.get(h);
        if (g) g.count++;
        else   groups.set(h, { count: 1, body: p.body, meta: p.meta });
    }

    // The majority denominator is the responsible-set size (expectedN), not the
    // count of surviving ok proposals handed in: failed fetches shrink the array
    // (the caller passes only ok proposals), and a bare proposals.length lets a
    // lone unreplicated body clear ceil((N+1)/2) with N=1 (item 2642). Falling
    // back to proposals.length when expectedN is absent preserves the 1-of-1
    // single-validator behaviour and every caller that passes no options.
    let N      = Math.max(proposals.length, (options && options.expectedN) || 0);
    let quorum = Math.ceil((N + 1) / 2);
    let winner = null;
    let best   = 0;
    for (let g of groups.values()) {
        if (g.count > best) { winner = g; best = g.count; }
    }
    return (winner && best >= quorum) ? { body: winner.body, meta: winner.meta } : null;
};

// Health probe for capability self-test. Hits a stable, free, non-caching
// endpoint that returns the caller's IP. Any 200 OK proves outbound HTTPS works.
exports.healthCheck = async () => {
    try {
        let res = await exports.fetch('https://checkip.amazonaws.com/', { maxResponseBytes: 64, timeoutMs: 5000 });
        return { ok: true, status: res.meta };
    } catch (e) {
        return { ok: false, error: e.message };
    }
};
