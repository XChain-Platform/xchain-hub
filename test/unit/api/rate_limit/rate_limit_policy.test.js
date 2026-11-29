'use strict';
// Copyright © 2025–2026 Dankest, LLC
// Based on XChain Platform by Dankest, LLC – https://dankest.llc
//
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// This file is part of XChain Platform. Licensed under the GNU Affero
// General Public License v3.0 or later; see LICENSE.md. A commercial
// license (without AGPL source-disclosure terms) is available -
// contact legal@dankest.llc.
// Per-IP rate-limit policy.
//
// These tests cover two measured failures when driving a chain-only node's
// price-history recovery at the shipped HUB_RATE_LIMIT_RPM default of 100:
//
//   1. the 429 came back as express-rate-limit's default text/html string, which
//      every JSON-RPC client on this surface reported as "Invalid JSON response:
//      Unexpected token 'T'" - naming neither the throttle nor the limit;
//   2. the guard fired on the node's OWN indexer, reaching its own hub container
//      over the docker bridge, so a supported recovery path only ran with the
//      limit raised to 60000 by hand.
//
// The live-server section is deliberately end to end through real
// express + express-rate-limit rather than asserting on the options object
// alone: the bug was never in the options we intended, it was in what the
// middleware actually put on the wire.
const { expect } = require('chai');
const sinon      = require('sinon');
const express    = require('express');
const rateLimit  = require('express-rate-limit');
const http       = require('http');
const fs         = require('fs');
const proxyquire = require('proxyquire').noPreserveCache();
const { waitUntil } = require('../../../helpers/waitUntil');
const policy = require('../../../../src/api/rate_limit_policy.js');
const { buildRateLimitOptions, isLocalCaller, normalizeIp, parseExemptLocal,
        RATE_LIMIT_RPC_ERROR_CODE } = policy;
{
    let registernormalizeip2;
    {
        function unwrapsAV4MappedIpv6AddressTest4() {
            expect(normalizeIp('::ffff:127.0.0.1')).to.equal('127.0.0.1');
            expect(normalizeIp('::ffff:172.17.0.4')).to.equal('172.17.0.4');
        }
        function stripsAnIpv6ZoneIndexTest5() {
            expect(normalizeIp('fe80::1%eth0')).to.equal('fe80::1');
        }
        function returnsEmptyStringForAnythingThatTest6() {
            for (const bad of [undefined, null, 42, {}, '', '   ']) expect(normalizeIp(bad)).to.equal('');
        }
        function normalizeipSuite3() {
            it('unwraps a v4-mapped IPv6 address', unwrapsAV4MappedIpv6AddressTest4);
            it('strips an IPv6 zone index', stripsAnIpv6ZoneIndexTest5);
            it('returns empty string for anything that is not a usable address', returnsEmptyStringForAnythingThatTest6);
        }
        registernormalizeip2 = function registerSuite() {
            describe('normalizeIp', normalizeipSuite3);
        };
    }
    let registerislocalcaller7;
    {
        function treatsTheWhole12700Test9() {
            expect(isLocalCaller('127.0.0.1')).to.equal(true);
            expect(isLocalCaller('127.13.9.200')).to.equal(true);
            expect(isLocalCaller('::1')).to.equal(true);
            expect(isLocalCaller('::ffff:127.0.0.1')).to.equal(true);
        }
        function treatsDockerBridgeAndRfc1918AddressesTest10() {
            // This is the case the whole exemption exists for: xchain-node points the indexer at the
            // hub container over a docker bridge address. Loopback alone fixes nothing because the
            // request reaches the hub through that private network interface.
            for (const ip of ['172.17.0.4', '172.31.255.254', '10.0.0.9', '10.255.255.255',
                              '192.168.1.20', '169.254.7.7']) {
                expect(isLocalCaller(ip), ip).to.equal(true);
            }
        }
        function treatsIpv6UniqueLocalAndLinkTest11() {
            expect(isLocalCaller('fd00::1')).to.equal(true);
            expect(isLocalCaller('fc00::abcd')).to.equal(true);
            expect(isLocalCaller('fe80::42:acff:fe11:2')).to.equal(true);
        }
        function doesNotExemptPublicAddressesTest12() {
            for (const ip of ['8.8.8.8', '203.0.113.7', '172.32.0.1', '172.15.255.255',
                              '11.0.0.1', '192.169.0.1', '2606:4700::1111']) {
                expect(isLocalCaller(ip), ip).to.equal(false);
            }
        }
        function failsClosedOnAnUnparseableAddressTest13() {
            for (const bad of [undefined, null, '', 'not-an-ip', '999.1.1.1', '1.2.3', '::']) {
                expect(isLocalCaller(bad), String(bad)).to.equal(false);
            }
        }
        function islocalcallerSuite8() {
            it('treats the whole 127.0.0.0/8 loopback block as local, not just 127.0.0.1', treatsTheWhole12700Test9);
            it('treats docker-bridge and RFC1918 addresses as local', treatsDockerBridgeAndRfc1918AddressesTest10);
            it('treats IPv6 unique-local and link-local as local', treatsIpv6UniqueLocalAndLinkTest11);
            it('does NOT exempt public addresses', doesNotExemptPublicAddressesTest12);
            it('fails closed on an unparseable address', failsClosedOnAnUnparseableAddressTest13);
        }
        registerislocalcaller7 = function registerSuite() {
            describe('isLocalCaller', islocalcallerSuite8);
        };
    }
    let registerparseexemptlocal14;
    {
        function defaultsOnWhenUnsetOrBlankTest16() {
            for (const raw of [undefined, null, '', '   ']) expect(parseExemptLocal(raw)).to.equal(true);
        }
        function acceptsTheUsualOffSpellingsTest17() {
            for (const raw of ['false', 'FALSE', '0', 'no', 'off', ' Off ']) {
                expect(parseExemptLocal(raw), raw).to.equal(false);
            }
        }
        function anythingElseLeavesTheExemptionOnTest18() {
            for (const raw of ['true', '1', 'yes']) expect(parseExemptLocal(raw)).to.equal(true);
        }
        function parseexemptlocalSuite15() {
            it('defaults ON when unset or blank', defaultsOnWhenUnsetOrBlankTest16);
            it('accepts the usual off spellings', acceptsTheUsualOffSpellingsTest17);
            it('anything else leaves the exemption on', anythingElseLeavesTheExemptionOnTest18);
        }
        registerparseexemptlocal14 = function registerSuite() {
            describe('parseExemptLocal', parseexemptlocalSuite15);
        };
    }
    let registerbuildratelimitoptions19;
    {
        function carriesTheRpmThroughAsTheTest21() {
            const opts = buildRateLimitOptions({ rpm: 250, windowMs: 60000 });
            expect(opts.limit).to.equal(250);
            expect(opts.windowMs).to.equal(60000);
            expect(opts.standardHeaders).to.equal(true);
            expect(opts.legacyHeaders).to.equal(false);
        }
        function fallsBackTo100Req60sTest22() {
            for (const rpm of [undefined, null, NaN, 0, -5, 'lots']) {
                expect(buildRateLimitOptions({ rpm }).limit, String(rpm)).to.equal(100);
            }
            expect(buildRateLimitOptions({ windowMs: 0 }).windowMs).to.equal(60000);
        }
        function skipsLocalCallersByDefaultAndTest23() {
            const { skip } = buildRateLimitOptions({});
            expect(skip({ ip: '172.17.0.4' })).to.equal(true);
            expect(skip({ ip: '127.0.0.1' })).to.equal(true);
            expect(skip({ ip: '203.0.113.7' })).to.equal(false);
            expect(skip({})).to.equal(false);
        }
        function enforcesOnEveryCallerWhenExemptlocalTest24() {
            const { skip } = buildRateLimitOptions({ exemptLocal: false });
            expect(skip({ ip: '172.17.0.4' })).to.equal(false);
            expect(skip({ ip: '127.0.0.1' })).to.equal(false);
        }
        function driveHandler(opts, req) {
            const res = {
                statusCode: 200, headers: {},
                setHeader (k, v) { this.headers[k.toLowerCase()] = v; },
                status (code) { this.statusCode = code; return this; },
                json (body) { this.body = body; return this; }
            };
            opts.handler(req, res);
            return res;
        }
        function answers429WithAJsonRpcTest25() {
            const opts = buildRateLimitOptions({ rpm: 100, windowMs: 60000 });
            const res  = driveHandler(opts, { ip: '203.0.113.7', body: { jsonrpc: '2.0', id: 77, method: 'pushpricebatch' } });
            expect(res.statusCode).to.equal(429);
            expect(res.body.jsonrpc).to.equal('2.0');
            expect(res.body.id).to.equal(77);
            expect(res.body.error.code).to.equal(RATE_LIMIT_RPC_ERROR_CODE);
            expect(res.body.error.message).to.contain('rate limit exceeded');
            expect(res.body.error.message).to.contain('100 requests per 60s');
            expect(res.body.error.message).to.contain('HUB_RATE_LIMIT_RPM');
            expect(res.body.error.data).to.deep.include({
                limit: 100, windowMs: 60000, retryAfterSeconds: 60, policy: 'per-ip', env: 'HUB_RATE_LIMIT_RPM'
            });
            expect(res.headers['retry-after']).to.equal('60');
        }
        function echoesANullIdForATest26() {
            const opts = buildRateLimitOptions({});
            expect(driveHandler(opts, { ip: '8.8.8.8', body: [{ id: 1 }, { id: 2 }] }).body.id).to.equal(null);
            expect(driveHandler(opts, { ip: '8.8.8.8' }).body.id).to.equal(null);
            expect(driveHandler(opts, { ip: '8.8.8.8', body: { id: { nested: true } } }).body.id).to.equal(null);
        }
        function notifiesOnlimitedOncePerRejectionAndTest27() {
            const onLimited = sinon.stub();
            const res = driveHandler(buildRateLimitOptions({ rpm: 7, onLimited }), { ip: '8.8.8.8', body: {} });
            expect(onLimited.calledOnce).to.equal(true);
            expect(onLimited.firstCall.args[0]).to.include({ limit: 7 });
            expect(res.statusCode).to.equal(429);
            const thrower = sinon.stub().throws(new Error('log sink down'));
            const res2 = driveHandler(buildRateLimitOptions({ rpm: 7, onLimited: thrower }), { ip: '8.8.8.8', body: {} });
            expect(res2.statusCode).to.equal(429);
            expect(res2.body.error.code).to.equal(RATE_LIMIT_RPC_ERROR_CODE);
        }
        function buildratelimitoptionsSuite20() {
            it('carries the rpm through as the express-rate-limit limit', carriesTheRpmThroughAsTheTest21);
            it('falls back to 100 req/60s on a garbage or non-positive rpm', fallsBackTo100Req60sTest22);
            it('skips local callers by default and never skips public ones', skipsLocalCallersByDefaultAndTest23);
            it('enforces on every caller when exemptLocal is off', enforcesOnEveryCallerWhenExemptlocalTest24);
            it('answers 429 with a JSON-RPC error envelope naming the limit', answers429WithAJsonRpcTest25);
            it('echoes a null id for a batch or bodyless request rather than inventing one', echoesANullIdForATest26);
            it('notifies onLimited once per rejection and never lets it break the response', notifiesOnlimitedOncePerRejectionAndTest27);
        }
        registerbuildratelimitoptions19 = function registerSuite() {
            describe('buildRateLimitOptions', buildratelimitoptionsSuite20);
        };
    }
    let registerliveExpressServer28;
    {
        // End to end through the real middleware: the defect is in what goes on the wire, so asserting
        // on the options object alone cannot catch it. The real express and express-rate-limit stack
        // verifies the response format and the request classification together.
        let server, port;
        function boot(opts, trustProxy) {
            return new Promise((resolve) => {
                const app = express();
                app.set('trust proxy', trustProxy);
                app.use(rateLimit(buildRateLimitOptions(opts)));
                app.use(express.json());
                app.post('/', (req, res) => res.json({ jsonrpc: '2.0', id: req.body.id, result: { accepted: true } }));
                server = app.listen(0, '127.0.0.1', () => { port = server.address().port; resolve(); });
            });
        }
        function post(id, headers) {
            return new Promise((resolve, reject) => {
                const body = JSON.stringify({ jsonrpc: '2.0', id, method: 'pushpricebatch', params: {} });
                const req = http.request({
                    hostname: '127.0.0.1', port, path: '/', method: 'POST',
                    headers: Object.assign({
                        'Content-Type': 'application/json',
                        'Content-Length': Buffer.byteLength(body)
                    }, headers || {})
                }, (res) => {
                    let data = '';
                    res.on('data', (c) => { data += c; });
                    res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: data }));
                });
                req.on('error', reject);
                req.write(body);
                req.end();
            });
        }
        async function aThrottledPublicCallerGetsATest30() {
            // trust proxy 'loopback' only, so the XFF from our loopback socket
            // resolves req.ip to the public address and the exemption misses it.
            await boot({ rpm: 2, windowMs: 60000 }, 'loopback');
            const xff = { 'X-Forwarded-For': '203.0.113.7' };
            expect((await post(1, xff)).status).to.equal(200);
            expect((await post(2, xff)).status).to.equal(200);
            const limited = await post(3, xff);
            expect(limited.status).to.equal(429);
            expect(limited.headers['content-type']).to.contain('application/json');
            expect(limited.headers['retry-after']).to.equal('60');
            expect(limited.headers['ratelimit-limit']).to.equal('2');
            // The whole point: without the JSON-RPC envelope this line throws on "Too many requests, ...".
            const parsedBody = JSON.parse(limited.body);
            expect(parsedBody.error.code).to.equal(RATE_LIMIT_RPC_ERROR_CODE);
            expect(parsedBody.error.message).to.contain('2 requests per 60s');
            expect(parsedBody.error.data.limit).to.equal(2);
            expect(parsedBody.id).to.equal(null);
        }
        async function aLoopbackCallerReplayingFarPastTest31() {
            // The verify condition is a chain-only node replaying a batch-bearing chain. It pushes far
            // more than the cap and must not be throttled by its own hub at shipped defaults, while the
            // public caller and the explicitly disabled exemption remain bounded by the same cap.
            await boot({ rpm: 2, windowMs: 60000 }, 'loopback, uniquelocal');
            for (let i = 1; i <= 25; i++) {
                const res = await post(i);
                expect(res.status, 'push ' + i).to.equal(200);
                expect(JSON.parse(res.body).result.accepted).to.equal(true);
            }
        }
        async function theSameReplayIsThrottledOnceTest32() {
            await boot({ rpm: 2, windowMs: 60000, exemptLocal: false }, 'loopback, uniquelocal');
            expect((await post(1)).status).to.equal(200);
            expect((await post(2)).status).to.equal(200);
            const limited = await post(3);
            expect(limited.status).to.equal(429);
            expect(JSON.parse(limited.body).error.code).to.equal(RATE_LIMIT_RPC_ERROR_CODE);
        }
        function liveExpressServerSuite29() {
            this.timeout(10000);
            afterEach(function (done) {
                if (!server) return done();
                server.close(() => { server = null; done(); });
            });
            it('a throttled public caller gets a 429 the client can JSON.parse', aThrottledPublicCallerGetsATest30);
            it('a loopback caller replaying far past the cap is never throttled', aLoopbackCallerReplayingFarPastTest31);
            it('the same replay IS throttled once the operator turns the exemption off', theSameReplayIsThrottledOnceTest32);
        }
        registerliveExpressServer28 = function registerSuite() {
            describe('live express server', liveExpressServerSuite29);
        };
    }
    let registerapiJsWiring33;
    {
        // api.js self-starts on require, so asserting its wiring requires booting it under proxyquire
        // and reading the options handed to express-rate-limit. This keeps the check on the actual
        // application boundary where environment policy becomes middleware configuration.
        async function bootApiCapturingLimiters(env) {
            const mockApp = {
                use: sinon.stub(), get: sinon.stub(), post: sinon.stub(), set: sinon.stub(),
                listen: sinon.stub().callsFake((p, h, cb) => { if (cb) cb(); })
            };
            const mockServer = { listen: sinon.stub().callsFake((p, h, cb) => { if (cb) cb(); }), on: sinon.stub() };
            const mockExpress = sinon.stub().returns(mockApp);
            mockExpress.json = sinon.stub().returns(function expressJson() {});
            const rateLimitStub = sinon.stub().returns(function rateLimitMw() {});
            const mockHub = new Proxy({}, {
                get: (t, p) => { if (!(p in t)) t[p] = sinon.stub().callsFake(async () => ({})); return t[p]; }
            });
            const keys = ['HUB_API_KEY', 'HUB_ALLOW_UNAUTHENTICATED', 'HUB_RATE_LIMIT_RPM', 'HUB_AUTH_RATE_LIMIT_RPM',
                          'HUB_RATE_LIMIT_EXEMPT_LOCAL', 'HUB_DB_HOST', 'HUB_DB_PORT', 'HUB_DB_NAME',
                          'HUB_DB_USER', 'HUB_DB_PASS', 'HUB_PORT',
                          'P2P_VALIDATOR_ADDR', 'ORACLE_EPOCH_START', 'HUB_NETWORK'];
            const saved = {};
            for (const k of keys) { saved[k] = process.env[k]; delete process.env[k]; }
            Object.assign(process.env, {
                HUB_DB_HOST: 'localhost', HUB_DB_PORT: '3306', HUB_DB_NAME: 'testdb',
                HUB_DB_USER: 'root', HUB_DB_PASS: 'pass', HUB_PORT: '9999',
                HUB_API_KEY: 'test-hub-key'
            }, env);
            try {
                proxyquire('../../../../src/api', {
                    'dotenv': { config: sinon.stub() },
                    'express': mockExpress,
                    'helmet': sinon.stub().returns(function helmetMw() {}),
                    'cors': sinon.stub().returns(function corsMw() {}),
                    'express-rate-limit': rateLimitStub,
                    'express-json-rpc-router': sinon.stub().returns(function routerMw() {}),
                    'http': { createServer: sinon.stub().returns(mockServer) },
                    'ws': { Server: sinon.stub().returns({ on: sinon.stub() }) },
                    'geoip-lite': { lookup: sinon.stub().returns(null) },
                    './XChainHub': function () { return mockHub; }
                });
                // The async boot reads HUB_AUTH_RATE_LIMIT_RPM, so keep the env until it has.
                await waitUntil(() => rateLimitStub.callCount >= 3, { label: 'api.js boot to install the rate limiters' });
            } finally {
                for (const [k, v] of Object.entries(saved)) {
                    if (v === undefined) delete process.env[k]; else process.env[k] = v;
                }
            }
            return rateLimitStub.args.map((args) => args[0]);
        }
        async function installsThePolicyOptionsExemptionOnTest35() {
            const [opts] = await bootApiCapturingLimiters({});
            expect(opts.limit).to.equal(100);
            expect(opts.windowMs).to.equal(60000);
            expect(opts.skip({ ip: '172.17.0.4' })).to.equal(true);
            expect(opts.skip({ ip: '203.0.113.7' })).to.equal(false);
            expect(typeof opts.handler).to.equal('function');
        }
        async function honoursHubRateLimitRpmAndTest36() {
            const [opts] = await bootApiCapturingLimiters({
                HUB_RATE_LIMIT_RPM: '4200', HUB_RATE_LIMIT_EXEMPT_LOCAL: 'false'
            });
            expect(opts.limit).to.equal(4200);
            expect(opts.skip({ ip: '172.17.0.4' })).to.equal(false);
        }
        function validatorEnv(extra) {
            return Object.assign({ P2P_VALIDATOR_ADDR: 'validator-1', ORACLE_EPOCH_START: '1700000000000',
                                    HUB_NETWORK: 'regtest' }, extra);
        }
        // The 60000 fleet value lives in the key-holders' tier; the keyless surface stays at 100.
        async function aValidatorHubDefaultsToTheFleetTest37() {
            const [publicTier, authTier] = await bootApiCapturingLimiters(validatorEnv({}));
            expect(publicTier.limit).to.equal(100);
            expect(authTier.limit).to.equal(60000);
            expect(authTier.skip({ ip: '203.0.113.7', originalUrl: '/', headers: { 'x-api-key': 'test-hub-key' } })).to.equal(false);
            expect(publicTier.skip({ ip: '203.0.113.7', originalUrl: '/', headers: { 'x-api-key': 'test-hub-key' } })).to.equal(true);
            expect(publicTier.skip({ ip: '203.0.113.7', originalUrl: '/', headers: {} })).to.equal(false);
        }
        async function anExplicitHubRateLimitRpmStillWinsOnATest38() {
            const [publicTier, authTier] = await bootApiCapturingLimiters(validatorEnv({
                HUB_RATE_LIMIT_RPM: '4200', HUB_AUTH_RATE_LIMIT_RPM: '9000' }));
            expect(publicTier.limit).to.equal(4200);
            expect(authTier.limit).to.equal(9000);
        }
        function apiJsWiringSuite34() {
            this.timeout(10000);
            it('installs the policy options, exemption on, at the shipped default of 100', installsThePolicyOptionsExemptionOnTest35);
            it('honours HUB_RATE_LIMIT_RPM and HUB_RATE_LIMIT_EXEMPT_LOCAL=false', honoursHubRateLimitRpmAndTest36);
            it('a validator hub keeps 100 public and gives key-holders the 60000 fleet tier', aValidatorHubDefaultsToTheFleetTest37);
            it('explicit HUB_RATE_LIMIT_RPM and HUB_AUTH_RATE_LIMIT_RPM win on a validator hub', anExplicitHubRateLimitRpmStillWinsOnATest38);
        }
        registerapiJsWiring33 = function registerSuite() {
            describe('api.js wiring', apiJsWiringSuite34);
        };
    }
    let registercommentblocks39;
    {
        function keepsCommentBlocksAtMostThreeLinesTest41() {
            const source = fs.readFileSync(require.resolve('../../../../src/api/rate_limit_policy.js'), 'utf8');
            const comments = source.match(/\/\*[\s\S]*?\*\/|(?:^[ \t]*\/\/[^\n]*(?:\n|$))+/gm) || [];
            const oversized = comments
                .filter((comment) => !comment.includes('SPDX-License-Identifier'))
                .map((comment) => comment.replace(/\n$/, ''))
                .filter((comment) => comment.split('\n').length > 3)
                .map((comment) => comment.split('\n')[0].trim());
            expect(oversized, 'oversized comment blocks').to.deep.equal([]);
        }
        function commentblocksSuite40() {
            it('keeps every non-license comment block to at most three lines', keepsCommentBlocksAtMostThreeLinesTest41);
        }
        registercommentblocks39 = function registerSuite() {
            describe('source comments', commentblocksSuite40);
        };
    }
    function hubPerIpRateLimitPolicySuite1() {
        afterEach(function () { sinon.restore(); });
        registernormalizeip2();
        registerislocalcaller7();
        registerparseexemptlocal14();
        registerbuildratelimitoptions19();
        registerliveExpressServer28();
        registerapiJsWiring33();
        registercommentblocks39();
    }
    describe('hub per-IP rate-limit policy', hubPerIpRateLimitPolicySuite1);
}
