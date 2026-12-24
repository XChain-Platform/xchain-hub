'use strict';

// Copyright © 2025-2026 Dankest, LLC
// SPDX-License-Identifier: AGPL-3.0-or-later

// A hub killed between arming an archive intent and sending it leaves a marker with no
// transaction on it. Publishing must recover from that by itself, but only when the sender
// is known to save before it sends.

const { expect } = require('chai');
const { ARCHIVE_ROWS, mkDb, mkPub, mkRound } = require('./helpers/archive_intent_harness.js');
const { DogeNetwork } = require('./helpers/doge_network_sim.js');

// The database as a killed process leaves it: copied while `broadcastFn` runs, before any send.
async function killedWhileSigning(arm){
    let left = null;
    const db = mkDb({ rows: ARCHIVE_ROWS });
    const freeze = () => { left = db.archives.map(row => Object.assign({}, row)); throw Object.assign(new Error('killed'), { neverSent: true }); };
    const { pub, identity } = mkPub(db);
    const net = new DogeNetwork();
    net.connect(pub);
    await arm(pub, identity, freeze).catch(() => {});
    expect(left, 'the intent was armed').to.have.length(1);
    left[0].intent_at = new Date(Date.now() - 48 * 3600000);
    return { net, db: mkDb({ rows: ARCHIVE_ROWS, archives: left }) };
}

function armRound(declares, seq = 7){
    return (pub, identity, freeze) => {
        const round = mkRound(pub, identity, async () => freeze(), seq);
        round.signer.broadcastFn.callsBeforeBroadcast = declares;
        return pub.publishArchive(round);
    };
}

async function nextRound(net, db){
    const { pub, identity } = mkPub(db);
    net.connect(pub);
    const round = mkRound(pub, identity, null, 8);
    round.signer = net.signer();
    return { pub, result: await pub.publishArchive(round).catch(error => error) };
}

describe('StateAnchorPublisher: a hub killed before its archive head was sent', function(){
    it('publishes again once the marker expired, because its signer saves before it sends', async function(){
        const { net, db } = await killedWhileSigning(armRound(true));
        await nextRound(net, db);
        expect(net.paidHeads).to.have.length(1);
        expect(db.archives.find(row => row.batch_seq === 7).settled_at).to.not.equal(null);
    });

    it('publishes again after a kill in the built-in pipeline', async function(){
        const { net, db } = await killedWhileSigning((pub, identity, freeze) => {
            const round = mkRound(pub, identity, null, 7);
            pub.defaultBroadcast = async () => freeze();
            round.signer = { encoder: {}, walletSignFn: async () => '' };
            return pub.publishArchive(round);
        });
        await nextRound(net, db);
        expect(net.paidHeads).to.have.length(1);
    });

    it('publishes again after a kill in a bundle that carries an archive', async function(){
        const section = { chain: 'BTC', network: 'regtest', checkpoint_seq: 1, block_index: 1 };
        const { net, db } = await killedWhileSigning((pub, _identity, freeze) => {
            const broadcastFn = Object.assign(async () => freeze(), { callsBeforeBroadcast: true });
            return pub.sendBundle({ broadcastFn }, [section], 'ANCHOR|3|regtest', { batchSeq: 7, cp: section });
        });
        await nextRound(net, db);
        expect(net.paidHeads).to.have.length(1);
    });

    it('holds, and says so, when the signer does not declare that it saves first', async function(){
        const { net, db } = await killedWhileSigning(armRound(false));
        const { pub, result } = await nextRound(net, db);
        expect(result).to.equal('intent_held');
        expect(pub.getAnchorStats().archiveHold).to.include({ reason: 'no_identity', needsOperator: false });
        expect(net.paidHeads).to.have.length(0);
    });

    it('does not read a marker as unsent once its signer reported a funding transaction', async function(){
        const net = new DogeNetwork(), db = mkDb({ rows: ARCHIVE_ROWS });
        const { pub, identity } = mkPub(db);
        net.connect(pub);
        const broadcastFn = Object.assign(async () => {
            throw Object.assign(new Error('timeout'), { fundsCommitted: true, phase1Txid: 'f'.repeat(64) });
        }, { callsBeforeBroadcast: true });
        await pub.publishArchive(mkRound(pub, identity, broadcastFn, 7)).catch(() => {});
        db.archives[0].intent_at = new Date(Date.now() - 48 * 3600000);
        const { result } = await nextRound(net, db);
        expect(result).to.equal('intent_held');
        expect(net.paidHeads).to.have.length(0);
    });
});
