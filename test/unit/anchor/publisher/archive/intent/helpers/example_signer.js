'use strict';

// Load a signer module written like docs/examples/doge-signer.example.js against the simulated
// DOGE network, with the SDK, dotenv and carrier checks stubbed.

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { signedTx, txidOf, PARENT, ADDRESS } = require('./doge_network_sim.js');

const EXAMPLE = path.join(__dirname, '..', '..', '..', '..', '..', '..', '..', 'docs', 'examples', 'doge-signer.example.js');

// The SDK encoder and wallet the module calls. Signing yields real transaction bytes.
function sdkFor(net){
    let payload = null;
    const encoder = {
        createTx: async params => { payload = params.data; return { psbt: 'fund', encoding: 'P2SH' }; },
        spendP2sh: async params => ({ psbt: 'reveal:' + params.p2shHash }),
        broadcastTx: async hex => {
            const txid = net.accept(hex);
            const parts = String(payload).split('|');
            if(signed.reveals.has(txid) && parts[1] === '1'){
                net.paidHeads.push(txid);
                net.meta.set(txid, { seq: Number(parts[11]), count: Number(parts[12]), crc: parts[13], chunks: Number(parts[14]) });
            }
            return { txid };
        }
    };
    const signed = { reveals: new Set() };
    const wallet = {
        signPsbt: () => { const txHex = signedTx(PARENT, net.salt++); return { txHex, txid: txidOf(txHex) }; },
        signRevealPsbt: psbt => {
            const txHex = signedTx(psbt.split(':')[1], net.salt++), txid = txidOf(txHex);
            signed.reveals.add(txid);
            return { txHex, txid };
        }
    };
    return { encoder, wallet };
}

function loadExampleSigner(net, file){
    const { encoder, wallet } = sdkFor(net);
    const stubs = {
        path, dotenv: { config: () => ({ parsed: {} }) },
        '@dankest-llc/xchain-sdk': { XChainSDK: function(){ this.requireEncoder = () => encoder; this.wallet = wallet; } },
        '@dankest-llc/xchain-sdk/src/carrier/reconcile_encoded.js': { reconcileEncoded: () => ({ phaseFunding: [] }) },
        '@dankest-llc/xchain-sdk/src/carrier/bind_action_carrier.js':
            { assertCarrierBinding: () => undefined, assertPhaseFundingBound: () => undefined },
        '@dankest-llc/xchain-sdk/src/carrier/bind_reveal_inputs.js': { assertRevealInputsBound: () => undefined },
        '@dankest-llc/xchain-sdk/src/protocol/networks.js': { getNetwork: () => ({}) }
    };
    const module = { exports: {} };
    vm.runInNewContext(fs.readFileSync(file || EXAMPLE, 'utf8'), {
        require: id => { if(!stubs[id]) throw new Error('unexpected require: ' + id); return stubs[id]; },
        module, exports: module.exports, __dirname: path.dirname(EXAMPLE), console,
        process: { env: { DOGE_NETWORK: 'dogecoin-testnet', DOGE_WIF: 'test-wif', DOGE_ADDRESS: ADDRESS,
            DOGE_ENCODER_URL: 'http://encoder.invalid', DOGE_MAX_PUBLISH_FEE_SATS: '100000000',
            DOGE_MAX_PHASE_FUNDING_SATS: '100000000' } },
        Number, String, Error, Promise, Object
    }, { filename: 'signer.js' });
    return module.exports;
}

module.exports = { loadExampleSigner };
