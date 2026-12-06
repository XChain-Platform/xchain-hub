/*********************************************************************
 *
 * Copyright © 2025-2026 Dankest, LLC
 * Based on XChain Platform by Dankest, LLC - https://dankest.llc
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
 * Reconcile an encoder-authored PSBT with publisher intent before signing.
 *
 ********************************************************************/

'use strict';

const { reconcileEncoded } = require('@dankest-llc/xchain-sdk/src/carrier/reconcile_encoded.js');
const { assertCarrierBinding } = require('@dankest-llc/xchain-sdk/src/carrier/bind_action_carrier.js');
const { decodeActionStringFromPsbt } = require('@dankest-llc/xchain-sdk/src/cosigner/psbt_action_decode.js');
const { psbtPrevouts, scriptForAddress } = require('@dankest-llc/xchain-sdk/src/carrier/reconcile_encoded/script_matching.js');
const coins = require('../../coins');
const config = require('../../config');
const { assertSingleTxEncoding } = require('./two_phase_guard.js');

const DEFAULT_MAX_FEE_SATS = Object.freeze({
    BTC:  '1000000',
    DOGE: '100000000',
    LTC:  '10000000'
});

function normalizedIntent(intent){
    intent = intent || {};
    const coin = String(intent.coin || '').toUpperCase();
    const network = String(intent.network || config.HUB_NETWORK || 'mainnet').toLowerCase();
    const address = typeof intent.address === 'string' ? intent.address.trim() : '';
    if(!Object.prototype.hasOwnProperty.call(DEFAULT_MAX_FEE_SATS, coin))
        throw new Error((intent.who || 'publisher') + ': unsupported signing coin ' + coin);
    if(!['mainnet', 'testnet', 'regtest'].includes(network))
        throw new Error((intent.who || 'publisher') + ': HUB_NETWORK must name mainnet, testnet, or regtest before signing');
    if(!address) throw new Error((intent.who || 'publisher') + ': publisher address is required before signing');
    const configured = config['HUB_MAX_PUBLISH_FEE_SATS_' + coin];
    const maxFeeSats = intent.maxFeeSats ?? configured ?? DEFAULT_MAX_FEE_SATS[coin];
    return { coin, network, address, maxFeeSats, who: intent.who || 'publisher' };
}

function refusal(who, code, detail){
    return Object.assign(new Error(who + ': ' + detail), { code });
}

// Collects the output scripts the publisher address stands for under every network a
// hub coin defines, so an unset or wrong HUB_NETWORK cannot refuse an honest build.
// Every candidate commits to the address's own hash, so the wider set admits no other owner.
function publisherScripts(address){
    const scripts = [];
    for(const tick of coins.ALLOWED_COINS){
        for(const name of coins.NETWORKS){
            let net = null;
            try { net = coins.getCoinConfig(tick, name).net; } catch(e){ continue; }
            const script = net ? scriptForAddress(address, net) : null;
            if(script && !scripts.some(s => Buffer.compare(s, script) === 0)) scripts.push(Buffer.from(script));
        }
    }
    return scripts;
}

// Requires every input to spend the publisher address. Change back to an input's own
// script is otherwise authorized, so an encoder-added foreign input would turn the
// publisher's value into change for whoever owns that input.
function assertPublisherInputs(psbtHex, address, who){
    const owned = publisherScripts(address);
    if(!owned.length) throw refusal(who, 'UNKNOWN_PUBLISHER_ADDRESS',
        'publisher address ' + address + ' parses under no configured coin network');
    const prevouts = psbtPrevouts(psbtHex);
    if(!prevouts || !prevouts.length) throw refusal(who, 'UNRECONCILABLE_PSBT',
        'encoder PSBT inputs carry no readable previous outputs');
    prevouts.forEach((prevout, index) => {
        const script = Buffer.from(prevout.script);
        if(!owned.some(s => Buffer.compare(s, script) === 0)) throw refusal(who, 'FOREIGN_INPUT',
            'input ' + index + ' does not spend the publisher address ' + address);
    });
}

function reconcilePublishPsbt(psbtResult, intent){
    assertSingleTxEncoding(psbtResult, intent && intent.who);
    const checked = normalizedIntent(intent);
    if(!psbtResult || typeof psbtResult.psbt !== 'string' || !psbtResult.psbt)
        throw new Error(checked.who + ': encoder returned no PSBT');
    const network = coins.getCoinConfig(checked.coin, checked.network).net;
    const result = reconcileEncoded(psbtResult.psbt, {
        network,
        changeAddresses: [checked.address],
        callerIdentities: [checked.address],
        customOutputs: null,
        maxFeeSats: checked.maxFeeSats,
        label: checked.who
    });
    assertPublisherInputs(psbtResult.psbt, checked.address, checked.who);
    const decoded =decodeActionStringFromPsbt(psbtResult.psbt, { network });
    if(!decoded || decoded.ok !== true)
        throw new Error(checked.who + ': signed PSBT has no decodable action carrier (' +
            String(decoded && decoded.reason || 'unknown') + ')');
    assertCarrierBinding({
        psbt: psbtResult.psbt,
        actionString: intent && intent.payload,
        encoding: psbtResult.encoding,
        carrierScripts: psbtResult.carrierScripts,
        network,
        callerIdentities: [checked.address],
        label: checked.who
    });
    return result;
}

async function signReconciled(walletSignFn, psbtResult, intent, ...signerArgs){
    reconcilePublishPsbt(psbtResult, intent);
    return await walletSignFn(psbtResult.psbt, ...signerArgs);
}

module.exports = { DEFAULT_MAX_FEE_SATS, normalizedIntent, reconcilePublishPsbt, signReconciled };
