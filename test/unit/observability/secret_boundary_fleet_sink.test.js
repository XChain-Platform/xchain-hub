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

const { expect } = require('chai');
const util = require('util');
const observability = require('../../../src/observability/index.js');
const shipperModule = require('../../../src/observability/logShipper.js');
const configQueries = require('../../../src/db/configs.js');
const { buildRpcController } = require('../../../src/api/rpc/index.js');
const { scrubMessage, redactFields } = require('../../../src/observability/logShipper.js');

const FACTORY_NAME = /^(?:get|create).*?(?:Logger|LogShipper)$/i;
const SECRET = 'registry-secret-canary';

function loggerFactories() {
  const found = [];
  for (const [moduleName, loggerModule] of [['observability', observability], ['logShipper', shipperModule]]) {
    for (const [name, factory] of Object.entries(loggerModule)) {
      if (typeof factory === 'function' && FACTORY_NAME.test(name)) found.push({ moduleName, name, factory });
    }
  }
  return found;
}

function configReaderNames() {
  return Object.entries(configQueries).filter(([, fn]) => {
    if (typeof fn !== 'function') return false;
    const source = Function.prototype.toString.call(fn);
    return /\bselect\b/i.test(source) && /\bfrom\s+configs\b/i.test(source)
      && (/\bparam_value\b/i.test(source) || /\bselect\s+\*/i.test(source));
  }).map(([name]) => name).sort();
}

function configRows() {
  return [{ coin: 'bitcoin', network: 'mainnet', module: 'node', param_name: 'rpc_pass',
    param_value: SECRET, updated_at: 0 }];
}

function configTree() {
  return { bitcoin: { mainnet: { node: { rpc_pass: SECRET } } } };
}

function rpcStub(readerNames, used, name = 'root') {
  const target = function () {};
  return new Proxy(target, {
    get(_object, property) {
      if (property === 'then' || typeof property === 'symbol') return undefined;
      return rpcStub(readerNames, used, property);
    },
    apply() {
      if (readerNames.has(name)) used.add(name);
      if (name === 'getAllConfigs') return Promise.resolve(configTree());
      if (readerNames.has(name)) return Promise.resolve(configRows());
      return Promise.resolve([]);
    },
  });
}

async function settle(value) {
  let timer;
  const timeout = new Promise((resolve) => { timer = setTimeout(() => resolve({ timedOut: true }), 500); });
  try { return await Promise.race([Promise.resolve(value).catch((error) => ({ error: error.message })), timeout]); }
  finally { clearTimeout(timer); }
}

// Name the registry-driven cases so the describe body stays a short list of titles.
async function drivesEveryLoggerFactory() {
  const output = [];
  const sink = Object.fromEntries(['log', 'info', 'warn', 'error', 'debug']
    .map((level) => [level, (...args) => output.push(util.format(...args))]));
  const originals = Object.fromEntries(Object.keys(sink).map((level) => [level, console[level]]));
  Object.assign(console, sink);
  try {
    const factories = loggerFactories();
    expect(factories.length).to.be.at.least(2);
    for (const entry of factories) {
      observability._resetObservability();
      observability.patchConsole({ service: 'registry-test', env: { XCHAIN_LOG_PATCH: '1', LOG_SHIP_ENABLED: '0' } });
      const created = entry.factory({ service: 'registry-test', env: { LOG_SHIP_ENABLED: '0' }, console: sink });
      const logger = created && created.logger || created;
      expect(logger && logger.error, `${entry.moduleName}.${entry.name}`).to.be.a('function');
      logger.error(`request http://user:${SECRET}@127.0.0.1/ failed`, { api_key: SECRET });
      if (logger.stop) await logger.stop();
    }
  } finally {
    observability._resetObservability();
    Object.assign(console, originals);
  }
  expect(output.join('\n')).not.to.include(SECRET);
}

async function enumeratesConfigReadersAndController() {
  const readers = new Set(configReaderNames());
  expect(readers.size).to.be.at.least(3);
  for (const name of readers) {
    let queried = false;
    const db = { doQuery: async () => { queried = true; return configRows(); } };
    await settle(configQueries[name].call(db));
    expect(queried, name).to.equal(true);
  }
  const used = new Set();
  const controller = buildRpcController(rpcStub(readers, used));
  const results = [];
  for (const method of Object.keys(controller)) results.push(await settle(controller[method]({}, {})));
  expect(Object.keys(controller).length).to.be.greaterThan(20);
  expect(used.has('getAllConfigs')).to.equal(true);
  expect(JSON.stringify(results)).not.to.include(SECRET);
}

describe('fleet log secret boundary', function () {
  const basicPassword = 'fleet-basic-password';
  const basic = Buffer.from(`user:${basicPassword}`).toString('base64');

  it('redacts Basic authorization values', function () {
    const output = scrubMessage(`Authorization: Basic ${basic}`);
    expect(output).not.to.include(basicPassword);
    expect(output).not.to.include(basic);
  });

  it('redacts URL userinfo passwords', function () {
    const output = scrubMessage('request http://user:fleet-userinfo-password@127.0.0.1:1/ failed');
    expect(output).not.to.include('fleet-userinfo-password');
  });

  it('redacts inspected Axios header pair arrays', function () {
    const error = { headers: { 'x-api-key': ['x-api-key', 'fleet-header-secret'] } };
    expect(scrubMessage(util.inspect(error, { depth: 4 }))).not.to.include('fleet-header-secret');
  });

  it('scrubs credential-bearing strings nested in fields', function () {
    const fields = { request: { _header: 'Authorization: Basic ' + basic } };
    expect(util.inspect(redactFields(fields), { depth: 4 })).not.to.include(basic);
  });

  it('drives every logger factory exported by the production logger modules', drivesEveryLoggerFactory);

  it('enumerates config readers and the RPC controller from production registries', enumeratesConfigReadersAndController);
});
