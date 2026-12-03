/*********************************************************************
 *
 * Copyright © 2025-2026 Dankest, LLC
 * Based on XChain Platform by Dankest, LLC - https://dankest.llc
 *
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 **********************************************************************
 *
 * Pipeline test: encoder-authored PSBT intent reconciliation.
 *
 ********************************************************************/

'use strict';

const assert = require('assert');
const AttestationRelay = require('../../../../src/attestation/relay.js');
const AttestationPublisher = require('../../../../src/attestation/publisher.js');
const batchBroadcast = require('../../../../src/attestation/batch_publisher/broadcast.js');
const dogeRail = require('../../../../src/rollcall/round/doge_rail.js');
const FullNodeChallengeRound = require('../../../../src/consensus/full_node_challenge_round.js');
const OraclePublisher = require('../../../../src/oracle/publisher.js');
const StateAnchorPublisher = require('../../../../src/anchor/publisher.js');
const { ADDRESS, OTHER_SCRIPT, foreignInputPsbtForAction, psbtForAction } =
    require('../../../helpers/valid_psbt.js');

const ACTION = 'SEND|0|TOK|1|1RecipientAAAAAAAAAAAAAAAAAAAAAAAA|m';

// Each runner drives one built-in signing site from its public entry point.
const SITES = {
    StateAnchorPublisher(encoder, walletSign){
        const pub = Object.assign(Object.create(StateAnchorPublisher.prototype),
            { dogeAddress: ADDRESS, network: 'regtest', allowUnconfirmedInputs: false });
        return pub.buildSignedAnchorTx(ACTION, { encoder, walletSignFn: walletSign });
    },
    OraclePublisher(encoder, walletSign){
        const pub = new OraclePublisher({});
        Object.assign(pub, { encoder, walletSignFn: walletSign, dogeAddress: ADDRESS,
            dogePubkeyHex: '02' + 'cd'.repeat(32) });
        return pub.defaultBroadcast(ACTION);
    },
    AttestationPublisher(encoder, walletSign){
        const pub = new AttestationPublisher({});
        Object.assign(pub, { encoder, walletSignFn: walletSign, btcAddress: ADDRESS,
            btcPubkeyHex: '02' + 'ab'.repeat(32) });
        return pub.defaultBroadcast(ACTION);
    },
    AttestationBatchPublisher(encoder, walletSign){
        const pub = Object.assign(Object.create(batchBroadcast),
            { encoder, walletSignFn: walletSign, dogeAddress: ADDRESS, allowUnconfirmedInputs: false });
        return pub.defaultBroadcast(ACTION);
    },
    AttestationRelay(encoder, walletSign){
        const relay = { encoder, walletSignFn: walletSign, btcAddress: ADDRESS };
        return AttestationRelay.prototype.defaultBroadcast.call(relay, ACTION);
    },
    RollcallRound(encoder, walletSign){
        const round = Object.assign(Object.create(dogeRail), { hub: null, broadcastFn: null,
            getBalanceFn: null, encoder, walletSignFn: walletSign, dogeAddress: ADDRESS });
        return round.broadcast(ACTION);
    },
    FullNodeChallengeRound(encoder, walletSign){
        const round = { signerChainMismatch: () => null, broadcastFn: null,
            encoder, walletSignFn: walletSign, btcAddress: ADDRESS };
        return FullNodeChallengeRound.prototype.broadcastVerdict.call(round, ACTION);
    }
};

function siteEncoder(psbtFor, calls){
    return {
        getUtxos: async () => [{ txid: 'a'.repeat(64), vout: 0, value: 100000, confirmations: 6 }],
        createTx: async (params) => {
            calls.create = params;
            return { psbt: psbtFor(params.data), encoding: 'OP_RETURN', reservation: { id: 'f'.repeat(32) } };
        },
        releaseInputs: async () => { calls.release++; },
        broadcastTx: async () => { calls.broadcast++; return { txid: 'sent' }; }
    };
}

async function driveSite(run, psbtFor){
    const calls = { sign: 0, broadcast: 0, release: 0, create: null, error: null };
    const walletSign = async () => { calls.sign++; return '00'.repeat(32); };
    try { await run(siteEncoder(psbtFor, calls), walletSign); } catch(e){ calls.error = e; }
    return calls;
}

const REFUSALS = [
    { name: 'an output paying someone else', psbtFor: () => psbtForAction(ACTION, { outputScript: OTHER_SCRIPT }) },
    { name: 'an encoder-added foreign input', psbtFor: () => foreignInputPsbtForAction(ACTION) },
    { name: 'a carrier holding another action', psbtFor: () => psbtForAction('SEND|0|TOK|9|1Other|m') }
];

describe('PSBT intent guard at every built-in signing site', function(){
    for(const [site, run] of Object.entries(SITES)){
        describe(site, function(){
            it('signs and sends the honest build once', async function(){
                const calls = await driveSite(run, () => psbtForAction(ACTION));
                assert.strictEqual(calls.error, null, calls.error && calls.error.message);
                assert.strictEqual(calls.sign, 1);
                assert.strictEqual(calls.create.attachPrevTx, true);
            });
            for(const refusal of REFUSALS){
                it('refuses ' + refusal.name + ' before the wallet hook', async function(){
                    const calls = await driveSite(run, refusal.psbtFor);
                    assert.ok(calls.error instanceof Error, 'the refusal surfaces');
                    assert.strictEqual(calls.sign, 0);
                    assert.strictEqual(calls.broadcast, 0);
                    assert.strictEqual(calls.release, 1, 'the reserved inputs are handed back');
                });
            }
        });
    }
});

describe('PSBT intent guard in a publisher pipeline', function(){
    it('releases a drain build without signing or broadcasting it', async function(){
        const calls = { sign: 0, broadcast: 0, release: 0, create: null };
        const encoder = {
            getUtxos: async () => [{ txid: 'a'.repeat(64), vout: 0, value: 100000 }],
            createTx: async (params) => {
                calls.create = params;
                return {
                    psbt: psbtForAction(ACTION, { outputScript: OTHER_SCRIPT }),
                    encoding: 'OP_RETURN',
                    reservation: { id: 'reserved-inputs' }
                };
            },
            releaseInputs: async () => { calls.release++; },
            broadcastTx: async () => { calls.broadcast++; return { txid: 'sent' }; }
        };
        const walletSign = async () => { calls.sign++; return 'signed'; };
        const relay = Object.create(AttestationRelay.prototype);
        relay.network = 'regtest';

        await assert.rejects(
            () => relay.defaultBroadcast(ACTION, encoder, ADDRESS, walletSign, 'BTC'),
            error => error.code === 'UNRECONCILED_OUTPUT');
        assert.strictEqual(calls.create.attachPrevTx, true);
        assert.strictEqual(calls.sign, 0);
        assert.strictEqual(calls.broadcast, 0);
        assert.strictEqual(calls.release, 1);
    });
});
