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
 * XChain Hub - Attestation Publisher: chain-era broadcast readiness
 *
 * Whether this publisher can deliver the chain-era ATTEST v7 its network has
 * armed. A v7 binds only on a BTC indexer and is too large for one OP_RETURN, so
 * the only route that lands it is a BTC-declaring operator signer whose broadcast
 * runs both P2SH phases; the reorg re-publish path also reads the BTC encoder.
 * The gap is logged, never fatal: a chain-era response this validator leads stays
 * in every responsible node's queue, and the failover sweep hands it to the next.
 * Installed on AttestationPublisher.prototype by src/attestation/publisher.js.
 *
 ********************************************************************/

'use strict';

const { isChainEraRequest, ATTEST_CHAIN_RESPONSE_KEY } = require('../response_mirror_era.js');
const gateRegistry = require('../../consensus/gate_registry');
const { getLogger } = require('../../observability');
const logger = getLogger();

module.exports = {

    // True when some request block on this network is chain era. Reads the start row alone: the era
    // is bounded, and its queued entries still need the BTC route after the end height.
    chainEraArmed(){
        return gateRegistry.activeAt(ATTEST_CHAIN_RESPONSE_KEY, this.hub && this.hub.network, 'BTC',
            gateRegistry.UNARMED - 1, null);
    },

    // The settings this publisher lacks for the armed chain era, or null when it is
    // ready, unarmed or switched off.
    chainEraBroadcastGap(){
        if (!this.enabled || !this.chainEraArmed()) return null;
        let missing = [];
        if (!this.broadcastFn || this._broadcastHookChain !== 'BTC')
            missing.push('an operator signer declaring BTC that exports broadcast(payload) (HUB_BTC_SIGNER_MODULE, ' +
                         'or a HUB_SIGNER_MODULE whose chains include "BTC")');
        if (!this.encoder)
            missing.push('BTC_ENCODER_URL (the chain-era re-publish reads the BTC encoder)');
        if (missing.length === 0) return null;
        return 'AttestationPublisher: the chain-era ATTEST v7 response is armed on ' + this.hub.network +
               ' and binds only on a BTC indexer, but this validator has no BTC route for it. Missing: ' +
               missing.join('; ') + '.';
    },

    // The one log line for an entry that meets no broadcaster: an ERROR naming the
    // gap when the entry is chain era and the route is missing, else the old warn.
    logNoBroadcaster(rid, requestBlock, warnText){
        let gap = isChainEraRequest(this.hub && this.hub.network, Number(requestBlock)) ? this.chainEraBroadcastGap() : null;
        if (gap) logger.error(gap + ' Entry ' + rid.substring(0,16) + '... stays queued.');
        else logger.warn(warnText);
    }
};
