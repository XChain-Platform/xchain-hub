/*********************************************************************
 *
 * Copyright © 2025-2026 Dankest, LLC
 * Based on XChain Platform by Dankest, LLC - https://dankest.llc
 *
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 ********************************************************************/

'use strict';

const crypto = require('crypto');
const path = require('path');
// Resolves the PSBT library the SDK itself ships, since the hub declares only the SDK.
const bitcoin = require(require.resolve('bitcoinjs-lib', {
    paths: [path.dirname(require.resolve('@dankest-llc/xchain-sdk/package.json'))]
}));

const PUBKEY = Buffer.from('0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798', 'hex');
const OTHER_KEY = Buffer.from('02c6047f9441ed7d6d3045406e95c07cd85a2ed016bca9c1538d4c6f6a5f5a3f07', 'hex');
const ACTION = 'SEND|0|TOK|1|1RecipientAAAAAAAAAAAAAAAAAAAAAAAA|m';

function obfuscate(plain, prevHash){
    const txid = Buffer.from(prevHash).reverse().toString('hex');
    const cipher = crypto.createCipheriv('aes-128-ctr', txid.slice(0, 16), txid.slice(16, 32));
    return Buffer.concat([cipher.update(plain), cipher.final()]);
}

function tagOutput(txid, encoding){
    const cipher = crypto.createCipheriv('aes-128-ctr', txid.slice(0, 16), txid.slice(16, 32));
    const plain = Buffer.concat([Buffer.from('XCHN'), Buffer.from(encoding.toLowerCase())]);
    return { script: bitcoin.payments.embed({ data: [Buffer.concat([cipher.update(plain), cipher.final()])] }).output,
        value: 0n };
}

function redeemFor(chunk, ownerHash){
    return bitcoin.script.compile([chunk, bitcoin.opcodes.OP_DROP, bitcoin.opcodes.OP_DUP,
        bitcoin.opcodes.OP_HASH160, ownerHash, bitcoin.opcodes.OP_EQUALVERIFY,
        bitcoin.opcodes.OP_CHECKSIG]);
}

function previous(script, value, fill){
    const tx = new bitcoin.Transaction();
    tx.addInput(Buffer.alloc(32, fill), 0);
    tx.addOutput(script, value);
    return tx;
}

function buildPhaseOne(network, owner, extraLeg){
    const encoded = bitcoin.script.compile([Buffer.from(ACTION)]);
    const redeems = [];
    for(let i = 0; i < encoded.length; i += 40)
        redeems.push(redeemFor(encoded.subarray(i, i + 40), owner.hash));
    const prev = previous(owner.output, 200000n, 5);
    const psbt = new bitcoin.Psbt({ network });
    psbt.addInput({ hash: prev.getHash(), index: 0, nonWitnessUtxo: prev.toBuffer() });
    for(const redeem of redeems)
        psbt.addOutput({ script: bitcoin.payments.p2sh({ redeem: { output: redeem }, network }).output,
            value: 1000n });
    if(extraLeg){
        const extra = redeemFor(Buffer.from('unbound'), owner.hash);
        psbt.addOutput({ script: bitcoin.payments.p2sh({ redeem: { output: extra }, network }).output,
            value: 1000n });
    }
    psbt.addOutput({ script: owner.output,
        value: 199000n - BigInt(redeems.length + (extraLeg ? 1 : 0)) * 1000n });
    return { psbt: psbt.toHex(), encoding: 'P2SH',
        carrierScripts: redeems.map(redeem => redeem.toString('hex')) };
}

function buildReveal(network, owner, commitHex, scripts, extraInput){
    const commit = bitcoin.Transaction.fromHex(commitHex);
    const psbt = new bitcoin.Psbt({ network });
    scripts.forEach((hex, index) => psbt.addInput({
        hash: commit.getHash(), index, nonWitnessUtxo: commit.toBuffer(),
        redeemScript: Buffer.from(hex, 'hex')
    }));
    let total = BigInt(scripts.length) * 1000n;
    if(extraInput){
        const redeem = redeemFor(Buffer.from('foreign'), owner.hash);
        const script = bitcoin.payments.p2sh({ redeem: { output: redeem }, network }).output;
        const foreign = previous(script, 1000n, 6);
        psbt.addInput({ hash: foreign.getHash(), index: 0, nonWitnessUtxo: foreign.toBuffer(),
            redeemScript: redeem });
        total += 1000n;
    }
    psbt.addOutput(tagOutput(commit.getId(), 'P2SH'));
    psbt.addOutput({ script: owner.output, value: total - 500n });
    return psbt.toHex();
}

function inlineDrain(network, owner){
    const attacker = bitcoin.payments.p2pkh({ pubkey: OTHER_KEY, network });
    const prev = previous(owner.output, 100000n, 7);
    const tagged = Buffer.concat([Buffer.from('XCHN'), bitcoin.script.compile([Buffer.from(ACTION)])]);
    const psbt = new bitcoin.Psbt({ network });
    psbt.addInput({ hash: prev.getHash(), index: 0, nonWitnessUtxo: prev.toBuffer() });
    psbt.addOutput({ script: bitcoin.payments.embed({ data: [obfuscate(tagged, prev.getHash())] }).output,
        value: 0n });
    psbt.addOutput({ script: attacker.output, value: 99000n });
    return psbt.toHex();
}

function unsignedTransaction(hex, network){
    const psbt = bitcoin.Psbt.fromHex(hex, { network });
    const tx = new bitcoin.Transaction();
    tx.version = psbt.version;
    tx.locktime = psbt.locktime;
    psbt.txInputs.forEach(input => tx.addInput(input.hash, input.index, input.sequence));
    psbt.txOutputs.forEach(output => tx.addOutput(output.script, output.value));
    return tx;
}

function referenceSignerScenario(network, options){
    const opts = options || {};
    const owner = bitcoin.payments.p2pkh({ pubkey: PUBKEY, network });
    const phaseOne = buildPhaseOne(network, owner, opts.extraCommitLeg);
    const calls = { sign: 0, revealSign: 0, broadcast: 0, createParams: null, spendParams: null };
    const wallet = {
        signPsbt: (hex) => {
            calls.sign++;
            const tx = unsignedTransaction(hex, network);
            return { txHex: tx.toHex(), txid: tx.getId() };
        },
        signRevealPsbt: (hex) => {
            calls.revealSign++;
            const tx = unsignedTransaction(hex, network);
            return { txHex: tx.toHex(), txid: tx.getId() };
        }
    };
    const encoder = {
        createTx: async (params) => { calls.createParams = params; return phaseOne; },
        spendP2sh: async (params) => {
            calls.spendParams = params;
            return { psbt: buildReveal(network, owner, params.p2shHex,
                phaseOne.carrierScripts, opts.extraRevealInput) };
        },
        broadcastTx: async () => { calls.broadcast++; return { txid: 'ok' }; }
    };
    return { address: owner.address, payload: ACTION, wallet, encoder, calls,
        drainPsbt: inlineDrain(network, owner) };
}

module.exports = { referenceSignerScenario };
