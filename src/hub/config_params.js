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
 * XChain Hub - Config Parameters
 *
 * The coin/network/module parameter tree this hub stores and serves: which
 * keys it accepts, how a pushed JSON document becomes rows, and the cursor
 * consumers poll it with.
 *
 ********************************************************************/

const { getLogger } = require('../observability');
const { PARAMETER_LIST, OPERATIONAL_PARAMS, JSON_BLOB_PARAMS, splitConfigDocument, isEmptyTree }
    = require('./config_scope.js');
const logger = getLogger();
const { validateConfigBlobs, serializeBlob, schemaActive } = require('./config_blob_schema.js');

// self_sync rides the same string-parameter path as the rest of this list: it
// marks a checkpoint-schema descriptor (coin/network module "checkpoint",
// row 39 / #4138 decoupling) as one the explorer's own HubMirrorSyncManager
// self-provisions and populates, rather than an externally-maintained hub
// schema. Coerced to the string "true"/"false" like every other value here;
// xchain-explorer's db.js reads it back with `=== true || === 'true'`.
//
// hub_url travels WITH self_sync, in the same checkpoint block, and belongs on this
// list for that reason: a self-syncing explorer needs the hub endpoint its mirror
// writer follows, and xchain-node ships the two together precisely so they cannot
// arrive by different paths. This list is the path, and while it named self_sync
// alone it silently dropped the endpoint out of every pushed block - so an explorer
// whose container env carried no HUB_API_URL was told to self-sync with nowhere to
// sync from, and served a mirror nothing writes (or, once the explorer started
// refusing that state, no mirror at all: the hub-mirrored routes then 500 per
// request for that coin while its siblings answer normally).
//
// These notes describe entries of PARAMETER_LIST in config_scope.js, which is
// node-local: written on this hub only and never replicated through config consensus.

const HUB_NETWORKS       = new Set(["mainnet", "testnet", "regtest"]);
const FORBIDDEN_KEYS      = new Set(['__proto__', 'constructor', 'prototype']);

function isConfigObject(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function firstForbiddenKey(json) {
    if (!isConfigObject(json)) return null;
    for (let coin of Object.keys(json)) {
        if (FORBIDDEN_KEYS.has(coin)) return coin;
        let coinLevel = json[coin];
        if (!isConfigObject(coinLevel)) continue;
        for (let network of Object.keys(coinLevel)) {
            if (FORBIDDEN_KEYS.has(network)) return network;
            let networkLevel = coinLevel[network];
            if (!isConfigObject(networkLevel)) continue;
            for (let module of Object.keys(networkLevel)) {
                if (FORBIDDEN_KEYS.has(module)) return module;
            }
        }
    }
    return null;
}

// The string-valued parameters of one (coin, network, module): the transport
// keys every module carries, then the operational ones.
function collectParamRows(rows, moduleLevel, nextCoin, nextNetwork, nextModule) {
    for(let nextParam of PARAMETER_LIST){
        let nextValue = moduleLevel[nextParam];
        if(nextValue === null || nextValue === undefined) continue;

        if (typeof nextValue !== 'string') {
            logger.warn('XChainHub.applyConfig: non-string value for ' + nextParam + ': coercing');
            nextValue = String(nextValue);
        }
        if (nextValue.length > 1024) {
            throw new Error('Config value for ' + nextParam + ' exceeds max length of 1024 chars');
        }

        rows.push({
            coin:       nextCoin,
            network:    nextNetwork,
            module:     nextModule,
            paramName:  nextParam,
            paramValue: nextValue
        });
    }

    for(let nextParam of OPERATIONAL_PARAMS){
        let nextValue = moduleLevel[nextParam];
        if(nextValue === null || nextValue === undefined) continue;

        if (typeof nextValue !== 'string') {
            logger.warn('XChainHub.applyConfig: non-string value for ' + nextParam + ': coercing');
            nextValue = String(nextValue);
        }
        if (nextValue.length > 1024) {
            throw new Error('Config value for ' + nextParam + ' exceeds max length of 1024 chars');
        }

        rows.push({
            coin:       nextCoin,
            network:    nextNetwork,
            module:     nextModule,
            paramName:  nextParam,
            paramValue: nextValue
        });
    }
}

// The JSON blob params (GAS_SCHEDULE, STAKING), serialized to a JSON string
// before storage.
function collectJsonBlobRows(rows, moduleLevel, nextCoin, nextNetwork, nextModule, strict) {
    // The JSON blob params (GAS_SCHEDULE, STAKING), serialized to a JSON
    // string before storage.
    for(let nextParam of JSON_BLOB_PARAMS){
        let nextValue = moduleLevel[nextParam];
        if (strict && nextParam in moduleLevel) {
            if (!Object.hasOwn(moduleLevel, nextParam)) throw new Error('Inherited config blob parameter');
            nextValue = serializeBlob(nextParam, nextValue);
        } else if(nextValue === null || nextValue === undefined) continue;

        if (typeof nextValue === 'object') {
            nextValue = JSON.stringify(nextValue);
        } else if (typeof nextValue !== 'string') {
            nextValue = String(nextValue);
        }
        if (nextValue.length > 1024) {
            throw new Error('Config value for ' + nextParam + ' exceeds max length of 1024 chars');
        }

        rows.push({
            coin:       nextCoin,
            network:    nextNetwork,
            module:     nextModule,
            paramName:  nextParam,
            paramValue: nextValue
        });
    }
}

class ConfigParams {

    // Infer only when every object-valued network slot names the same recognized
    // network. Preserve explicit settings and refuse ambiguous input.
    learnNetworkFromConfig(json){
        if(this.network) return this.network;
        if(!isConfigObject(json)) return this.network;

        let learnedNetwork = null;
        for(const coinLevel of Object.values(json)){
            if(!isConfigObject(coinLevel)) continue;
            for(const [network, networkLevel] of Object.entries(coinLevel)){
                if(!isConfigObject(networkLevel)) continue;
                if(!HUB_NETWORKS.has(network)) return this.network;
                if(learnedNetwork !== null && learnedNetwork !== network) return this.network;
                learnedNetwork = network;
            }
        }

        if(learnedNetwork !== null && this.capabilitySnapshot &&
           typeof this.capabilitySnapshot.assertCanonicalReorgBuffer === 'function') {
            this.capabilitySnapshot.assertCanonicalReorgBuffer(
                this.capabilitySnapshot.reorgBufferBlocks, learnedNetwork);
        }
        if(learnedNetwork !== null) this.network = learnedNetwork;
        return this.network;
    }

    async addParametersFromJson(json){
        let forbidden = firstForbiddenKey(json);
        if (forbidden) throw new Error('Config key "' + forbidden + '" is not allowed');
        validateConfigBlobs(json, this.network, 0, true);
        if(!this.consensus){
            await this.applyConfig(json);
            return true;
        }
        // Write node-local keys here before proposing, so a non-leader refusal
        // still leaves this hub with its own endpoints, and propose only the
        // shared params so no credential or host reaches a peer.
        let { local, shared } = splitConfigDocument(json);
        if(!isEmptyTree(local)) await this.applyConfig(local);
        if(!isEmptyTree(shared)) await this.consensus.propose(shared);
        return true;
    }

    async applyConfig(json, blockHeight = 0, writeSeq = null){
        if (!json || typeof json !== 'object' || Array.isArray(json))
            throw new Error('Config must be a non-null object');
        if (writeSeq !== null && (!Number.isSafeInteger(writeSeq) || writeSeq < 0))
            throw new Error('Config write sequence must be a non-negative safe integer');
        validateConfigBlobs(json, this.network, blockHeight);

        let rows = [];
        for(let nextCoin of Object.keys(json)){
            if(nextCoin === '') continue;
            if(FORBIDDEN_KEYS.has(nextCoin)) {
                logger.warn('XChainHub.applyConfig: skipping forbidden config key');
                continue;
            }
            let coinLevel = json[nextCoin];
            if (!isConfigObject(coinLevel)) continue;

            for(let nextNetwork of Object.keys(coinLevel)){
                if (FORBIDDEN_KEYS.has(nextNetwork)) {
                    logger.warn('XChainHub.applyConfig: skipping forbidden config key');
                    continue;
                }
                let networkLevel = coinLevel[nextNetwork];
                if (!isConfigObject(networkLevel)) continue;

                for(let nextModule of Object.keys(networkLevel)){
                    if (FORBIDDEN_KEYS.has(nextModule)) {
                        logger.warn('XChainHub.applyConfig: skipping forbidden config key');
                        continue;
                    }
                    let moduleLevel = networkLevel[nextModule];
                    if (!isConfigObject(moduleLevel)) continue;

                    collectParamRows(rows, moduleLevel, nextCoin, nextNetwork, nextModule);
                    collectJsonBlobRows(rows, moduleLevel, nextCoin, nextNetwork, nextModule,
                        schemaActive(this.network, blockHeight));
                }
            }
        }

        if(rows.length > 0){
            if (writeSeq === null) await this.db.setParams(rows);
            else await this.db.setParamsAtSeq(rows, writeSeq);
        }
    }

    // sinceUpdatedAt (optional): an epoch-seconds cursor. Supplied, only rows changed
    // after that instant come back; omit it for the full tree.
    async getAllConfigs(sinceUpdatedAt){
        return await this.db.getAllConfigs(sinceUpdatedAt);
    }

    // High-water mark (epoch seconds) consumers thread back as the cursor above.
    async getConfigWatermark(){
        return await this.db.getConfigWatermark();
    }

    // Last committed PBFT sequence (0 on a fresh node), so consumers can detect a
    // committed config change between polls.
    async getLastSeq(){
        return await this.db.getLastSeq();
    }
}

module.exports = ConfigParams;
