'use strict';

const assert = require('node:assert/strict');
const Capabilities = require('../../../src/hub/capabilities.js');

describe('mainnet capability config startup', function () {
    it('refuses mainnet startup when HUB_CAPABILITY_CONFIG is absent', async function () {
        const hub = new Capabilities();
        hub.network = 'mainnet';
        await assert.rejects(hub.startCapabilities(null), { code: 'CAPABILITY_CONFIG_REQUIRED' });
    });

    it('refuses mainnet startup when the configured file cannot load', async function () {
        const hub = new Capabilities();
        hub.network = 'mainnet';
        hub.loadCapabilityConfigFile = function () {
            const error = new Error('fixture file is absent');
            error.code = 'ENOENT';
            throw error;
        };
        await assert.rejects(hub.startCapabilities('/fixture/capabilities.json'), { code: 'ENOENT' });
    });

    it('refuses mainnet startup when the file has no CAPABILITIES object', async function () {
        const hub = new Capabilities();
        hub.network = 'mainnet';
        hub.p2pConfig = {};
        hub.loadCapabilityConfigFile = function () {};
        hub.assertCanonicalMinStakes = function () {
            const error = new Error('canonical capabilities absent');
            error.code = 'CAPABILITY_UNCONFIGURED';
            throw error;
        };
        await assert.rejects(hub.startCapabilities('/fixture/capabilities.json'), {
            code: 'CAPABILITY_UNCONFIGURED',
        });
    });
});
