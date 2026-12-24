'use strict';

// Copyright © 2025-2026 Dankest, LLC
// SPDX-License-Identifier: AGPL-3.0-or-later

// One archive is paid for once. After a crash or a lost reply the first head may be in the
// mempool, mined, or gone, and "no mined head" alone must never buy a second one.

const { expect } = require('chai');
const { ARCHIVE_ROWS, mkDb, mkPub, mkRound, live } = require('./helpers/archive_intent_harness.js');
const { DogeNetwork, signedTx, txidOf, PARENT } = require('./helpers/doge_network_sim.js');
const { prepareBundleFoldArchive } = require('../../../../../../src/anchor/publisher/fold/adoption.js');

const HOUR = 3600000;
const age = db => { for(const row of db.archives) if(row.settled_at == null) row.intent_at = new Date(Date.now() - 48 * HOUR); };

// Publish batch `seq` on a fresh process over `db`; the crc is distinct per seq, as in production.
async function publish(net, db, seq, options){
    const { pub, identity } = mkPub(db);
    net.connect(pub);
    const round = mkRound(pub, identity, null, seq);
    round.crc = '0000000' + (seq % 10);
    round.signer = net.signer(options);
    let result;
    try { result = await pub.publishArchive(round); } catch(error){ result = error; }
    return { pub, result };
}

async function lostAt(step, options){
    const net = new DogeNetwork(), db = mkDb({ rows: ARCHIVE_ROWS });
    net.fail = step;
    await publish(net, db, 7, options);
    net.fail = null;
    age(db);
    return { net, db };
}

describe('StateAnchorPublisher: an archive head whose send was never confirmed', function(){
    registerLostReplyTests();
    registerResendTests();
    registerHeldLookupTests();
    registerSpentInputTests();
    registerOlderHubTests();
    registerOlderSignerTests();
    registerFoldTests();
    registerIdentityTests();
    registerTakeoverTests();
});

function registerLostReplyTests(){
    it('withdraws the intent when nothing was signed, and the next round pays once', async function(){
        const { net, db } = await lostAt('before signing');
        expect(db.archives).to.have.length(0);
        await publish(net, db, 8);
        expect(net.paidHeads).to.have.length(1);
    });

    it('holds while the first head waits in the mempool, however long that takes', async function(){
        const { net, db } = await lostAt('head sent');
        for(let pass = 1; pass <= 3; pass++){
            const { pub, result } = await publish(net, db, 8);
            expect(result).to.equal('intent_held');
            expect(pub.getAnchorStats().archiveHold).to.include({ batchSeq: 7, reason: 'in_mempool', needsOperator: false });
            expect(pub.getAnchorStats().archiveRoundsHeld).to.equal(1);
        }
        expect(net.paidHeads).to.have.length(1);
        expect(net.resent, 'a waiting transaction is not sent again').to.have.length(0);
    });

    it('finishes the first head once it is mined, then archives normally', async function(){
        const { net, db } = await lostAt('head sent');
        await publish(net, db, 8);
        net.mine();
        const { pub } = await publish(net, db, 8);
        expect(net.paidHeads).to.have.length(1);
        expect(db.archives.find(r => r.batch_seq === 7).settled_at).to.not.equal(null);
        expect(pub.getAnchorStats().archiveHold).to.equal(null);
        await publish(net, db, 9);
        expect(net.paidHeads, 'a later archive is a new head').to.have.length(2);
    });

}

function registerResendTests(){
    for(const step of ['signed, nothing sent', 'funding sent', 'head sent']){
        it('sends the same transactions again after "' + step + '" and a mempool drop', async function(){
            const { net, db } = await lostAt(step);
            net.drop();
            const saved = JSON.parse(db.archives[0].send_json);
            const { result, pub } = await publish(net, db, 8);
            expect(result).to.equal('intent_held');
            expect(net.resent).to.deep.equal(saved.txs.map(txidOf));
            expect(net.resent[1]).to.equal(saved.head);
            expect(pub.getAnchorStats().archiveHeadRebroadcasts).to.equal(1);
            expect(net.paidHeads.filter(txid => txid !== saved.head), 'no other head was paid for').to.have.length(0);
        });
    }

    it('resends only the reveal when the funding transaction is mined', async function(){
        const { net, db } = await lostAt('funding sent');
        net.mine();
        await publish(net, db, 8);
        expect(net.resent).to.deep.equal([JSON.parse(db.archives[0].send_json).head]);
        expect(net.paidHeads).to.have.length(0);
    });

}

function registerHeldLookupTests(){
    it('does not send anything while the operator has paused publishing', async function(){
        const { net, db } = await lostAt('head sent');
        net.drop();
        const { pub, identity } = mkPub(db);
        net.connect(pub).spendGuard.isPaused = () => true;
        const round = mkRound(pub, identity, null, 8);
        round.signer = net.signer();
        expect(await pub.publishArchive(round)).to.equal('intent_held');
        expect(pub.getAnchorStats().archiveHold.reason).to.equal('paused');
        expect(net.resent).to.have.length(0);
    });

    it('holds when the encoder cannot say where the transaction is', async function(){
        const { net, db } = await lostAt('head sent');
        net.encoder.getTxStatus = async () => { throw new Error('indeterminate, retry'); };
        const { result, pub } = await publish(net, db, 8);
        expect(result).to.equal('intent_held');
        expect(pub.getAnchorStats().archiveHold.reason).to.equal('status_unreadable');
        expect(net.paidHeads).to.have.length(1);
    });
}

function registerSpentInputTests(){
    async function spentCase(){
        const { net, db } = await lostAt('head sent');
        net.drop();
        net.spentParents.add(PARENT);
        const { pub, identity } = mkPub(db);
        net.connect(pub).dogeConfirmations = 6;
        const marker = db.archives[0];
        return { net, db, pub, identity, attempt: () => pub.resolveExpiredArchiveIntent(marker, net.signer()) };
    }

    it('releases only after the spend of its input is buried', async function(){
        const { net, db, pub, attempt } = await spentCase();
        expect(await attempt()).to.equal('held');
        expect(pub.archiveHold.reason).to.equal('inputs_spent_shallow');
        net.tip += 5;
        expect(await attempt()).to.equal('held');
        net.tip += 1;
        expect(await attempt()).to.equal('released');
        expect(db.archives[0].settled_at).to.not.equal(null);
        await publish(net, db, 8);
        expect(net.paidHeads, 'the replacement is refused by the simulated spent wallet input').to.have.length(1);
        net.spentParents.clear();
        await publish(net, db, 9);
        expect(net.paidHeads).to.have.length(2);
    });

    it('does not take a missing input as proof while its parent is unconfirmed', async function(){
        const { net, pub, attempt } = await spentCase();
        net.chain.delete(PARENT);
        net.tip += 100;
        expect(await attempt()).to.equal('held');
        expect(pub.archiveHold.reason).to.equal('inputs_unproven');
    });

    it('does not take the refusal as proof when our own transaction was mined meanwhile', async function(){
        const { net, db, pub, attempt } = await spentCase();
        const head = JSON.parse(db.archives[0].send_json).head;
        const refuse = net.encoder.broadcastTx;
        net.encoder.broadcastTx = async hex => { net.chain.add(head); return refuse(hex); };
        expect(await attempt()).to.equal('held');
        expect(pub.archiveHold.reason).to.equal('inputs_unproven');
        expect(await attempt()).to.equal('held');
        expect(pub.archiveHold.reason).to.equal('awaiting_indexer');
    });

    it('holds on any other refusal, a mempool conflict included', async function(){
        const { net, pub, attempt } = await spentCase();
        net.encoder.broadcastTx = async () => {
            throw Object.assign(new Error('Encoder RPC error: txn-mempool-conflict'),
                { rpcCode: -32010, rpcData: { reason: 'NODE_REJECTED', node_reason: 'SPEND_CONFLICT' } });
        };
        net.tip += 100;
        expect(await attempt()).to.equal('held');
        expect(pub.archiveHold).to.include({ reason: 'rebroadcast_refused', needsOperator: true });
    });
}

// A row as the previous release wrote it: no resume record and no saved transaction.
function olderRow(extra){
    const row = live(Object.assign({ batch_seq: 7, intent_at: new Date(Date.now() - 48 * HOUR) }, extra));
    delete row.backfilled_at; delete row.finalized_at; delete row.rewarded_at;
    return row;
}

function registerOlderHubTests(){
    it('holds an expired round of an older hub that nothing identifies, and says so', async function(){
        const net = new DogeNetwork(), db = mkDb({ rows: ARCHIVE_ROWS, archives: [olderRow()] });
        const { result, pub } = await publish(net, db, 8);
        expect(result).to.equal('intent_held');
        expect(net.paidHeads).to.have.length(0);
        expect(pub.getAnchorStats().archiveHold).to.include({ batchSeq: 7, reason: 'no_identity', needsOperator: false });
    });

    it('holds an older round whose recorded transaction is in the mempool, and releases it mined', async function(){
        const net = new DogeNetwork(), head = signedTx(PARENT, 99), txid = txidOf(head);
        net.accept(head);
        const db = mkDb({ rows: ARCHIVE_ROWS, archives: [olderRow({ txid, sent_at: new Date() })] });
        expect((await publish(net, db, 8)).result).to.equal('intent_held');
        expect(net.paidHeads).to.have.length(0);
        net.drop();
        const dropped = await publish(net, db, 8);
        expect(dropped.pub.getAnchorStats().archiveHold.reason).to.equal('dropped_unproven');
        net.chain.add(txid);
        await publish(net, db, 8);
        expect(net.paidHeads).to.have.length(1);
    });

    it('releases an older round once the indexer shows its seq mined from this address', async function(){
        const net = new DogeNetwork(), db = mkDb({ rows: ARCHIVE_ROWS, archives: [olderRow()] });
        net.heads.push({ seq: 7, crc: 'other', count: 1, chunks: 1, txid: 'c'.repeat(64) });
        await publish(net, db, 8);
        expect(net.paidHeads).to.have.length(1);
    });

    it('clears several old leftovers that a later mined archive already replaced', async function(){
        const net = new DogeNetwork();
        const db = mkDb({ rows: ARCHIVE_ROWS, archives: [olderRow({ batch_seq: 3 }), olderRow({ batch_seq: 5 })] });
        net.heads.push({ seq: 6, crc: 'other', count: 1, chunks: 1, txid: 'c'.repeat(64) });
        await publish(net, db, 8);
        expect(net.paidHeads).to.have.length(1);
        expect(db.archives.filter(r => r.settled_at == null)).to.have.length(0);
    });

}

function registerOlderSignerTests(){
    it('holds a reply lost by a signer that ignores beforeBroadcast until the head is mined', async function(){
        const { net, db } = await lostAt('head sent', { legacy: true });
        const { pub, result } = await publish(net, db, 8);
        expect(result).to.equal('intent_held');
        expect(pub.getAnchorStats().archiveHold.reason).to.equal('maybe_in_mempool');
        net.mine();
        await publish(net, db, 8);
        expect(net.paidHeads).to.have.length(1);
        expect(db.archives.filter(r => r.settled_at == null)).to.have.length(0);
    });

    it('keeps the reveal a signer without beforeBroadcast reports, and sends it again', async function(){
        const net = new DogeNetwork(), db = mkDb({ rows: ARCHIVE_ROWS });
        const funding = signedTx(PARENT, 50), reveal = signedTx(txidOf(funding), 51);
        const { pub, identity } = mkPub(db);
        net.connect(pub).anchorDeadLetterPath = null;
        const round = mkRound(pub, identity, async () => {
            net.accept(funding);
            throw Object.assign(new Error('reveal refused'), { fundsCommitted: true, phase1Txid: txidOf(funding),
                revealTxid: txidOf(reveal), revealTxHex: reveal });
        }, 7);
        await pub.publishArchive(round).catch(() => {});
        age(db);
        await publish(net, db, 8);
        expect(net.resent).to.deep.equal([txidOf(reveal)]);
        expect(net.paidHeads).to.have.length(0);
    });
}

function registerFoldTests(){
    const collect = async (net, db) => {
        const { pub } = mkPub(db);
        net.connect(pub);
        let built = 0;
        pub.findExistingBundle = async () => null;
        pub.collectFoldArchive = async () => { built++; return null; };
        await prepareBundleFoldArchive(pub, [{}], 'regtest', 100, true, net.signer());
        return built;
    };

    it('builds no folded archive while an earlier head is unresolved', async function(){
        const { net, db } = await lostAt('head sent');
        expect(await collect(net, db)).to.equal(0);
        net.mine();
        expect(await collect(net, db), 'the pass that finishes the old round builds none').to.equal(0);
        expect(await collect(net, db)).to.equal(1);
    });

    it('saves the signed bundle that carries an archive before it is sent', async function(){
        const net = new DogeNetwork(), db = mkDb({ rows: ARCHIVE_ROWS });
        const { pub } = mkPub(db);
        net.connect(pub);
        net.fail = 'head sent';
        const section = { chain: 'BTC', network: 'regtest', checkpoint_seq: 1, block_index: 1 };
        await pub.sendBundle(net.signer(), [section], 'ANCHOR|3|regtest', { batchSeq: 7, cp: section }).catch(() => {});
        expect(net.mempool.has(JSON.parse(db.archives[0].send_json).head)).to.equal(true);
    });

    it('settles the marker of a folded archive that completed', async function(){
        const net = new DogeNetwork(), db = mkDb({ rows: ARCHIVE_ROWS });
        const { pub, identity } = mkPub(db);
        net.connect(pub);
        await pub.recordArchiveIntent('regtest', 7);
        await pub.completeFoldArchive(mkRound(pub, identity, null, 7), net.signer(), 'd'.repeat(64));
        expect(db.archives[0].settled_at).to.not.equal(null);
    });
}

function registerIdentityTests(){
    it('sends nothing when the signed transaction cannot be saved', async function(){
        const net = new DogeNetwork(), db = mkDb({ rows: ARCHIVE_ROWS });
        const { pub, identity } = mkPub(db);
        net.connect(pub);
        pub.db = Object.assign(Object.create(db), {
            updateAnchorPublishedArchiveSend: async () => { throw new Error('db down'); }
        });
        const round = mkRound(pub, identity, null, 7);
        round.signer = net.signer();
        await pub.publishArchive(round).catch(() => {});
        expect(net.paidHeads).to.have.length(0);
        expect(net.mempool.size).to.equal(0);
        expect(db.archives, 'nothing was sent, so nothing holds the next round').to.have.length(0);
    });

    it('records the built-in pipeline transaction before broadcast_tx sees it', async function(){
        const net = new DogeNetwork(), db = mkDb({ rows: ARCHIVE_ROWS });
        const { pub } = mkPub(db);
        const hex = signedTx(PARENT, 5);
        let savedAtSend = null;
        pub.buildSignedAnchorTx = async (_payload, _signer, opts) => { await opts.beforeBroadcast([hex]); return hex; };
        const encoder = { broadcastTx: async () => { savedAtSend = db.archives[0].send_json; return { txid: txidOf(hex) }; } };
        await pub.recordArchiveIntent('regtest', 7);
        await pub.archiveHeadBroadcaster({ encoder }, 'regtest', 7)('payload');
        expect(JSON.parse(savedAtSend).head).to.equal(txidOf(hex));
    });

    it('looks for a marker whose saved transaction does not reproduce its txid as if none were saved', async function(){
        const { net, db } = await lostAt('head sent');
        const saved = JSON.parse(db.archives[0].send_json);
        saved.head = 'e'.repeat(64);
        db.archives[0].send_json = JSON.stringify(saved);
        const { pub, result } = await publish(net, db, 8);
        expect(result).to.equal('intent_held');
        expect(pub.getAnchorStats().archiveHold.reason).to.equal('maybe_in_mempool');
        expect(net.paidHeads).to.have.length(1);
        expect(net.resent).to.have.length(0);
    });
}

function registerTakeoverTests(){
    it('a second process on the same database holds too', async function(){
        const { net, db } = await lostAt('head sent');
        expect((await publish(net, db, 8)).result).to.equal('intent_held');
        expect(net.paidHeads).to.have.length(1);
    });

    // Known limit: intents are not shared between hubs, so a backup with its own database
    // cannot see the first hub's unmined head. The election ladder only delays it.
    it('a backup hub with its own database is not covered and pays for its own head', async function(){
        const { net } = await lostAt('head sent');
        await publish(net, mkDb({ rows: ARCHIVE_ROWS }), 8);
        expect(net.paidHeads).to.have.length(2);
    });
}
