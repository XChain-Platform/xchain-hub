/*********************************************************************
 *
 * Copyright © 2025–2026 Dankest, LLC
 * Based on XChain Platform by Dankest, LLC – https://dankest.llc
 *
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 **********************************************************************
 *
 * Reference HUB_SIGNER_MODULE: DOGE publisher pipeline via xchain-sdk.
 *
 * The hub's on-chain publishers (PRICE v0 / ANCHOR) hand this module a raw
 * wire payload via the `broadcast` hook. XChain payloads exceed OP_RETURN
 * size, so they ride the TWO-PHASE P2SH encoding: a phase-1 transaction
 * funds P2SH outputs whose redeem scripts embed the data, and a phase-2
 * transaction spends them, revealing the data on-chain. Only phase 2 is
 * decodable. The hub's built-in walletSign-only pipeline covers just
 * phase 1, so a production signer module should export `broadcast` (this
 * full pipeline, mirroring sdk lifecycleManager.submitAction) rather than
 * rely on `walletSign` alone.
 *
 * Install (host running the hub container via xchain-node):
 *
 *   1. mkdir ~/hub-signer && cd ~/hub-signer
 *      cp <this file> signer.js
 *      npm install github:XChain-Platform/xchain-sdk dotenv
 *   2. Put the publisher key + pipeline config in ~/hub-signer/.env (chmod 600):
 *        DOGE_WIF=<WIF for the funded publisher address>
 *        DOGE_NETWORK=dogecoin-mainnet
 *        DOGE_ADDRESS=<publisher p2pkh address>
 *        DOGE_ENCODER_URL=<encoder JSON-RPC endpoint for this network>
 *        DOGE_MAX_PUBLISH_FEE_SATS=<absolute fee ceiling per transaction>
 *        DOGE_MAX_PHASE_FUNDING_SATS=<absolute carrier-funding ceiling>
 *        DOGE_FEE_PER_KB=0.01            # optional, coin/kB; omit → node estimate
 *      The key never leaves this directory; it is NOT part of the hub's
 *      container env or xchain-node config.
 *   3. Set on the host (xchain-node's .env):
 *        XCHAIN_NODE_HUB_SIGNER_DIR=/home/<user>/hub-signer
 *      and re-run `xchain-node update xchain-hub`. xchain-node mounts the
 *      directory read-only at /XChainHub/operator-signer and sets
 *        HUB_SIGNER_MODULE=/XChainHub/operator-signer/signer.js
 *   4. Also set DOGE_ADDRESS / DOGE_PUBKEY_HEX / DOGE_ENCODER_URL in the
 *      hub's own env (host .env passthrough). The publishers use them for
 *      election, balance checks, and low-balance warnings.
 *
 ********************************************************************/

const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '.env') });

const { XChainSDK } = require('@dankest-llc/xchain-sdk');
const { reconcileEncoded } = require('@dankest-llc/xchain-sdk/src/carrier/reconcile_encoded.js');
const { assertCarrierBinding, assertPhaseFundingBound } =
    require('@dankest-llc/xchain-sdk/src/carrier/bind_action_carrier.js');
const { assertRevealInputsBound } =
    require('@dankest-llc/xchain-sdk/src/carrier/bind_reveal_inputs.js');
const { getNetwork } = require('@dankest-llc/xchain-sdk/src/protocol/networks.js');

const NETWORK    = process.env.DOGE_NETWORK || 'dogecoin-mainnet';
const WIF        = process.env.DOGE_WIF || '';
const ADDRESS    = process.env.DOGE_ADDRESS || '';
const ENCODER    = process.env.DOGE_ENCODER_URL || '';
const MAX_FEE_SATS = process.env.DOGE_MAX_PUBLISH_FEE_SATS || '';
const MAX_PHASE_FUNDING_SATS = process.env.DOGE_MAX_PHASE_FUNDING_SATS || '';
const FEE_PER_KB = process.env.DOGE_FEE_PER_KB ? Number(process.env.DOGE_FEE_PER_KB) : undefined;

// Fail at load time (the hub treats a configured-but-broken signer as fatal):
// a signer module that cannot fulfill its contract must not boot quietly.
for (const [name, value] of [['DOGE_WIF', WIF], ['DOGE_ADDRESS', ADDRESS],
    ['DOGE_ENCODER_URL', ENCODER], ['DOGE_MAX_PUBLISH_FEE_SATS', MAX_FEE_SATS],
    ['DOGE_MAX_PHASE_FUNDING_SATS', MAX_PHASE_FUNDING_SATS]]) {
    if (!value) throw new Error('doge-signer: ' + name + ' is not set in ' + path.join(__dirname, '.env'));
}
for (const [name, value] of [['DOGE_MAX_PUBLISH_FEE_SATS', MAX_FEE_SATS],
    ['DOGE_MAX_PHASE_FUNDING_SATS', MAX_PHASE_FUNDING_SATS]]) {
    if(!/^(?:0|[1-9][0-9]*)$/.test(value)) throw new Error('doge-signer: ' + name + ' must be a non-negative integer');
}

const sdk = new XChainSDK({ network: NETWORK, encoderUrl: ENCODER });
const NETWORK_PARAMS = getNetwork(NETWORK);

function reconcileIntent(label){
    return {
        network: NETWORK_PARAMS,
        changeAddresses: [ADDRESS],
        callerIdentities: [ADDRESS],
        customOutputs: null,
        maxFeeSats: MAX_FEE_SATS,
        label
    };
}

// Set the hub's classification fields on a failure and return it. The SAME object
// is mutated where there is one, because the hub classifier reads err.response and
// err.message off the original and a fresh wrapper would drop both. A thrown
// non-object gets a carrier instead.
function tagFailure(err, prefix, fields) {
    const tagged = (err && typeof err === 'object') ? err : new Error(prefix + String(err));
    return Object.assign(tagged, fields);
}

module.exports = {
    // The coins this module can sign for. It holds ONE key, DOGE_WIF, against a
    // Dogecoin address, so DOGE is the whole list. The hub wires a publisher's sign,
    // broadcast and balance hooks only when the publisher's own rail appears here;
    // without the declaration it wired this module into BTC-rail publishers too, and
    // their payloads went out on Dogecoin at DOGE fee cost while the BTC side saw
    // nothing. Omitting it entirely means DOGE only, so an older module
    // keeps working, but a signer for another chain MUST declare it.
    chains: ['DOGE'],

    // Tells the hub that broadcast() below awaits beforeBroadcast before every first send.
    // Declare it only while that is true: the hub then reads an archive with nothing saved
    // as never sent.
    callsBeforeBroadcast: true,

    // Full publish pipeline for a raw wire payload string → { txid }.
    // Mirrors sdk lifecycleManager.submitAction's encode/sign/broadcast +
    // P2SH phase-2 reveal, minus the action-composition step (the hub hands
    // a ready payload). The returned txid is the PHASE-2 (reveal) txid when
    // two-phase encoding is used. That is the transaction indexers decode.
    //
    // Every failure carries what the hub needs to classify it (see
    // src/lib/guards/idempotent_broadcast.js): neverSent when nothing was
    // broadcast, fundsCommitted plus phase1Txid, revealTxid and revealTxHex when
    // phase 1 is on chain and its reveal did not go out, and no tag on a phase-1
    // broadcast failure, which the hub classifies from the error itself. Any
    // replacement signer that runs a multi-phase pipeline owes the caller the same.
    //
    // The hub passes beforeBroadcast for a payload it must never pay for twice. Await it
    // with the signed transactions before the first is sent. If a reply is then lost, the
    // hub can look the exact transaction up instead of holding its next archive.
    async broadcast(payload, { beforeBroadcast } = {}) {
        const encoder = sdk.requireEncoder();

        const txParams = { data: payload, pubkey: ADDRESS, change: ADDRESS,
            encoding: 'P2SH', attachPrevTx: true };
        if (FEE_PER_KB !== undefined) txParams.feePerKb = FEE_PER_KB;

        // Both transactions are built and signed before either is broadcast. The
        // signed phase 1 already has its final txid, so the reveal is built from it
        // here, and a reveal the encoder refuses or this key cannot sign stops the
        // publish while nothing is on chain. neverSent tells the hub this round
        // spent nothing and may be rebuilt.
        let signed, spendSigned = null, twoPhase;
        try {
            const encoded = await encoder.createTx(txParams);
            twoPhase = encoded.encoding === 'P2SH' || encoded.encoding === 'P2WSH';
            const phase1 = reconcileEncoded(encoded.psbt, Object.assign(reconcileIntent('publish transaction'), {
                phaseShapes: twoPhase ? ['p2sh', 'p2wsh'] : [],
                maxPhaseFundingSats: twoPhase ? MAX_PHASE_FUNDING_SATS : null
            }));
            assertCarrierBinding({
                psbt: encoded.psbt,
                actionString: payload,
                encoding: encoded.encoding,
                carrierScripts: encoded.carrierScripts,
                network: NETWORK_PARAMS,
                callerIdentities: [ADDRESS],
                rawData: null,
                label: 'publish transaction'
            });
            assertPhaseFundingBound({
                phaseFunding: phase1.phaseFunding,
                carrierScripts: encoded.carrierScripts,
                encoding: encoded.encoding,
                network: NETWORK_PARAMS,
                label: 'publish transaction'
            });
            signed   = sdk.wallet.signPsbt(encoded.psbt, WIF);
            if (twoPhase) {
                const spendParams = {
                    pubkey:   ADDRESS,
                    p2shHash: signed.txid,
                    p2shHex:  signed.txHex,
                    data:     payload,
                    encoding: encoded.encoding,
                    change:   ADDRESS,
                    attachPrevTx: true
                };
                if (FEE_PER_KB !== undefined) spendParams.feePerKb = FEE_PER_KB;
                const spendResult = await encoder.spendP2sh(spendParams);
                reconcileEncoded(spendResult.psbt, Object.assign(reconcileIntent('publish reveal'), {
                    requiredSpends: phase1.phaseFunding,
                    trustedPrevTxs: [signed.txHex]
                }));
                assertCarrierBinding({
                    psbt: spendResult.psbt,
                    actionString: payload,
                    rawData: null,
                    network: NETWORK_PARAMS,
                    label: 'publish reveal',
                    allowRevealTag: true
                });
                assertRevealInputsBound({
                    psbt: spendResult.psbt,
                    commitTxHex: signed.txHex,
                    carrierScripts: encoded.carrierScripts,
                    encoding: encoded.encoding,
                    network: NETWORK_PARAMS,
                    label: 'publish reveal'
                });
                spendSigned = sdk.wallet.signRevealPsbt(spendResult.psbt, WIF);
            }
            if (beforeBroadcast)
                await beforeBroadcast(twoPhase ? [signed.txHex, spendSigned.txHex] : [signed.txHex]);
        } catch (err) {
            throw tagFailure(err, 'doge-signer: publish failed before any broadcast: ', { neverSent: true });
        }

        // Phase 1: fund the data-carrying P2SH outputs. A failure here is left
        // untagged: a timeout may still have reached the node, and the hub reads
        // that from the error.
        await encoder.broadcastTx(signed.txHex);
        if (!twoPhase) return { txid: signed.txid };

        // Phase 2: reveal the payload on chain. Phase 1 has funded the P2SH outputs,
        // so a failure here is a POST-SPEND failure and has to say so on the way out.
        // The hub reads a definitive encoder rejection as safe to retry, and a retry
        // re-enters this function, runs createTx over fresh UTXOs and funds the same
        // payload a second time. fundsCommitted makes the hub fail closed instead;
        // phase1Txid is what an operator reconciles the funding transaction against,
        // and revealTxHex is the signed reveal that spends it, ready to rebroadcast.
        try {
            await encoder.broadcastTx(spendSigned.txHex);
        } catch (err) {
            throw tagFailure(err, 'doge-signer: reveal broadcast failed after funding: ', {
                fundsCommitted: true,
                phase1Txid:     signed.txid,
                revealTxid:     spendSigned.txid,
                revealTxHex:    spendSigned.txHex
            });
        }
        return { txid: spendSigned.txid, phase1_txid: signed.txid };
    },

    // Sign an encoder-built PSBT → signed raw tx hex. Kept for the hub's
    // built-in (phase-1-only) pipeline and balance plumbing; `broadcast`
    // above takes precedence when both are exported.
    async walletSign(psbtHex) {
        reconcileEncoded(psbtHex, reconcileIntent('walletSign transaction'));
        return sdk.wallet.signPsbt(psbtHex, WIF).txHex;
    }
};
