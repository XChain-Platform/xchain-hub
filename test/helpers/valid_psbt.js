/*********************************************************************
 *
 * Copyright © 2025-2026 Dankest, LLC
 * Based on XChain Platform by Dankest, LLC - https://dankest.llc
 *
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 ********************************************************************/

'use strict';

const crypto = require('node:crypto');
const path = require('node:path');
// Resolves the PSBT library the SDK itself ships, since the hub declares only the SDK.
const bitcoin = require(require.resolve('bitcoinjs-lib', {
    paths: [path.dirname(require.resolve('@dankest-llc/xchain-sdk/package.json'))]
}));

const NETWORK = bitcoin.networks.bitcoin;
const SEGWIT_NETWORK = bitcoin.networks.regtest;
const OWNER_KEY = Buffer.from('0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798', 'hex');
const OTHER_KEY = Buffer.from('02c6047f9441ed7d6d3045406e95c07cd85a2ed016bca9c1538d4c6f6a5f5a3f07', 'hex');
const OWNER = bitcoin.payments.p2pkh({ pubkey: OWNER_KEY, network: NETWORK });
const OTHER = bitcoin.payments.p2pkh({ pubkey: OTHER_KEY, network: NETWORK });
const SEGWIT_OWNER = bitcoin.payments.p2wpkh({ pubkey: OWNER_KEY, network: SEGWIT_NETWORK });

function carrierScript(prevHash, action){
    const tagged = Buffer.concat([Buffer.from('XCHN'),
        bitcoin.script.compile([Buffer.from(action, 'utf8')])]);
    const txid = Buffer.from(prevHash).reverse().toString('hex');
    const cipher = crypto.createCipheriv('aes-128-ctr', txid.slice(0, 16), txid.slice(16, 32));
    const encoded = Buffer.concat([cipher.update(tagged), cipher.final()]);
    return bitcoin.payments.embed({ data: [encoded] }).output;
}

function psbtForAction(action, options){
    const opts = options || {};
    const prevHash = Buffer.alloc(32, 7);
    const psbt = new bitcoin.Psbt({ network: NETWORK });
    psbt.addInput({ hash: prevHash, index: 0,
        witnessUtxo: { script: OWNER.output, value: 100000n } });
    psbt.addOutput({ script: carrierScript(prevHash, action), value: 0n });
    psbt.addOutput({ script: opts.outputScript || OWNER.output,
        value: opts.outputValue == null ? 99000n : opts.outputValue });
    return psbt.toHex();
}

function previousTx(script, value, fill){
    const tx = new bitcoin.Transaction();
    tx.addInput(Buffer.alloc(32, fill), 0);
    tx.addOutput(script, value);
    return tx;
}

function twoInputSegwitPsbtForAction(action){
    const prevs = [previousTx(SEGWIT_OWNER.output, 60000n, 3),
        previousTx(SEGWIT_OWNER.output, 50000n, 4)];
    const psbt = new bitcoin.Psbt({ network: SEGWIT_NETWORK });
    for(const prev of prevs){
        psbt.addInput({ hash: prev.getHash(), index: 0,
            witnessUtxo: { script: prev.outs[0].script, value: prev.outs[0].value },
            nonWitnessUtxo: prev.toBuffer() });
    }
    psbt.addOutput({ script: carrierScript(prevs[0].getHash(), action), value: 0n });
    psbt.addOutput({ script: SEGWIT_OWNER.output, value: 109000n });
    return psbt.toHex();
}

// Spends the publisher input plus an encoder-added input owned by someone else, and
// pays the publisher's value to that other owner as if it were change.
function foreignInputPsbtForAction(action){
    const prevs = [previousTx(OWNER.output, 100000n, 5), previousTx(OTHER.output, 1000n, 6)];
    const psbt = new bitcoin.Psbt({ network: NETWORK });
    for(const prev of prevs)
        psbt.addInput({ hash: prev.getHash(), index: 0, nonWitnessUtxo: prev.toBuffer() });
    psbt.addOutput({ script: carrierScript(prevs[0].getHash(), action), value: 0n });
    psbt.addOutput({ script: OTHER.output, value: 100000n });
    return psbt.toHex();
}

// Spends the publisher input plus an encoder-added foreign input and sends every output
// back to the publisher, so only the input ownership check can refuse it.
function foreignInputToPublisherPsbtForAction(action){
    const prevs = [previousTx(OWNER.output, 100000n, 5), previousTx(OTHER.output, 1000n, 6)];
    const psbt = new bitcoin.Psbt({ network: NETWORK });
    for(const prev of prevs)
        psbt.addInput({ hash: prev.getHash(), index: 0, nonWitnessUtxo: prev.toBuffer() });
    psbt.addOutput({ script: carrierScript(prevs[0].getHash(), action), value: 0n });
    psbt.addOutput({ script: OWNER.output, value: 100000n });
    return psbt.toHex();
}

// One unsigned single-key input: the only shape whose own script may take the change
// back when the rail network cannot parse the publisher address.
function oneInputSegwitPsbtForAction(action){
    const prev = previousTx(SEGWIT_OWNER.output, 60000n, 3);
    const psbt = new bitcoin.Psbt({ network: SEGWIT_NETWORK });
    psbt.addInput({ hash: prev.getHash(), index: 0,
        witnessUtxo: { script: prev.outs[0].script, value: prev.outs[0].value },
        nonWitnessUtxo: prev.toBuffer() });
    psbt.addOutput({ script: carrierScript(prev.getHash(), action), value: 0n });
    psbt.addOutput({ script: SEGWIT_OWNER.output, value: 59000n });
    return psbt.toHex();
}

module.exports = {
    ADDRESS: OWNER.address,
    OTHER_ADDRESS: OTHER.address,
    OTHER_SCRIPT: OTHER.output,
    PSBT: psbtForAction('test'),
    SEGWIT_ADDRESS: SEGWIT_OWNER.address,
    foreignInputPsbtForAction,
    foreignInputToPublisherPsbtForAction,
    oneInputSegwitPsbtForAction,
    psbtForAction,
    twoInputSegwitPsbtForAction
};
