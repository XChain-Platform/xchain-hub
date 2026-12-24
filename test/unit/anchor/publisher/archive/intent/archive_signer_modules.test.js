'use strict';

// Copyright © 2025-2026 Dankest, LLC
// SPDX-License-Identifier: AGPL-3.0-or-later

// Signer modules as operators run them: the shipped example, and a module that knows nothing
// of beforeBroadcast. Both load through the real loader and publish; only what the hub can
// prove about a lost reply differs.

const { expect } = require('chai');
const { ARCHIVE_ROWS, mkDb, mkPub, mkRound } = require('./helpers/archive_intent_harness.js');
const { DogeNetwork } = require('./helpers/doge_network_sim.js');
const { loadExampleSigner } = require('./helpers/example_signer.js');
const { buildSignerHooks, applySignerHooks } = require('../../../../../../src/lib/signer_loader.js');

// The same pipeline with the option ignored and no declaration.
function moduleWithoutTheOption(net){
    const example = loadExampleSigner(net);
    return { chains: ['DOGE'], walletSign: example.walletSign, broadcast: payload => example.broadcast(payload) };
}

async function publishWith(net, db, mod, seq){
    const { pub, identity } = mkPub(db);
    net.connect(pub).encoder = net.encoder;
    expect(applySignerHooks(pub, buildSignerHooks(mod, 'signer.js'), 'DOGE')).to.equal(true);
    const round = mkRound(pub, identity, null, seq);
    round.crc = '0000000' + seq;
    round.signer = pub.resolveSigner();
    const result = await pub.publishArchive(round);
    return { pub, result };
}

describe('StateAnchorPublisher: archives through an operator signer module', function(){
    const modules = { 'the shipped example': loadExampleSigner, 'a module without beforeBroadcast': moduleWithoutTheOption };
    for(const [name, load] of Object.entries(modules)){
        it('loads and publishes archive after archive with ' + name, async function(){
            const net = new DogeNetwork(), db = mkDb({ rows: ARCHIVE_ROWS }), mod = load(net);
            await publishWith(net, db, mod, 7);
            await publishWith(net, db, mod, 8);
            expect(net.paidHeads).to.have.length(2);
            expect(db.archives.map(row => row.txid)).to.deep.equal(net.paidHeads);
            expect(db.archives.every(row => row.settled_at != null)).to.equal(true);
        });
    }

    it('saves the signed transactions only with the module that hands them over', async function(){
        for(const [name, load] of Object.entries(modules)){
            const net = new DogeNetwork(), db = mkDb({ rows: ARCHIVE_ROWS });
            await publishWith(net, db, load(net), 7);
            const saved = db.archives[0].send_json;
            if(name === 'the shipped example') expect(JSON.parse(saved).head).to.equal(net.paidHeads[0]);
            else expect(saved).to.equal(null);
        }
    });
});
