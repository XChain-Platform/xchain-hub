'use strict';

// Copyright © 2025-2026 Dankest, LLC
// SPDX-License-Identifier: AGPL-3.0-or-later

// A held archive head whose signed transaction was not saved: the hub keeps looking on chain
// and in the mempool, and allows a new head only after 24 hours of completed lookups that
// found nothing. Every pass here is a fresh process over the same database.

const { expect } = require('chai');
const { ARCHIVE_ROWS, mkDb, mkPub, mkRound, live } = require('./helpers/archive_intent_harness.js');
const { DogeNetwork, signedTx, txidOf, PARENT } = require('./helpers/doge_network_sim.js');

const HOUR = 3600000;
const realNow = Date.now;
let clock;

// A row as a hub version without the record columns writes it.
function olderRow(extra){
    const row = live(Object.assign({ batch_seq: 7, intent_at: new Date(clock - 7 * HOUR) }, extra));
    delete row.backfilled_at; delete row.finalized_at; delete row.rewarded_at;
    return row;
}

function setup(...rows){
    return { net: new DogeNetwork(), db: mkDb({ rows: ARCHIVE_ROWS, archives: rows }) };
}

async function pass({ net, db }, seq = 8, options){
    const { pub, identity } = mkPub(db);
    net.connect(pub);
    const round = mkRound(pub, identity, null, seq);
    round.signer = net.signer(options);
    const result = await pub.publishArchive(round).catch(error => error);
    return { pub, result, hold: pub.getAnchorStats().archiveHold };
}

const later = hours => { clock += hours * HOUR; };

// One lookup an hour for `hours` hours; what the last one gave.
async function hourly(s, hours){
    let last = null;
    for(let i = 0; i < hours; i++){ later(1); last = await pass(s); }
    return last;
}

describe('StateAnchorPublisher: looking for an archive head that was not saved', function(){
    beforeEach(function(){ clock = realNow(); Date.now = () => clock; });
    afterEach(function(){ Date.now = realNow; });
    registerReleaseTests();
    registerFailedLookupTests();
    registerWaitingTests();
    registerKnownTxidTests();
    registerRecordTests();
    registerBetweenFlushesTests();
});

function registerReleaseTests(){
    it('releases an older hub marker after 24 hours of finding nothing, and not before', async function(){
        const s = setup(olderRow());
        const first = await pass(s);
        expect(first.result).to.equal('intent_held');
        expect(first.hold).to.include({ reason: 'no_identity', nothingFoundSince: clock });
        await hourly(s, 23);
        later(0.9);
        expect((await pass(s)).result).to.equal('intent_held');
        expect(s.net.paidHeads).to.have.length(0);
        later(0.2);
        await pass(s);
        expect(s.net.paidHeads).to.have.length(1);
        expect(s.db.archives.find(r => r.batch_seq === 7).settled_at, 'the row and its number stay').to.not.equal(null);
    });

    it('says once, plainly, that a second head may be paid for', async function(){
        const s = setup(olderRow()), lines = [];
        await pass(s);
        await hourly(s, 23);
        later(1);
        const { getLogger } = require('../../../../../../src/observability');
        const logger = getLogger(), warn = logger.warn;
        logger.warn = line => { lines.push(String(line)); };
        try { await pass(s); } finally { logger.warn = warn; }
        expect(lines.filter(line => /SECOND ARCHIVE HEAD MAY NOW BE PAID FOR/.test(line))).to.have.length(1);
    });

    it('does not make each older unnamed marker wait a day of its own', async function(){
        const s = setup(olderRow({ batch_seq: 3, intent_at: new Date(clock - 90 * HOUR) }),
            olderRow({ batch_seq: 5, intent_at: new Date(clock - 60 * HOUR) }), olderRow());
        await pass(s);
        await hourly(s, 24);
        expect(s.net.paidHeads).to.have.length(1);
        expect(s.db.archives.filter(r => r.settled_at == null)).to.have.length(0);
    });

    it('releases a marker whose signer does not save first', async function(){
        const s = setup();
        s.net.fail = 'head sent';
        await pass(s, 7, { legacy: true });
        s.net.fail = null;
        s.net.drop();
        later(7);
        expect((await pass(s)).hold.reason).to.equal('no_identity');
        await hourly(s, 24);
        expect(s.net.paidHeads, 'the lost head and the one after the day').to.have.length(2);
    });

    it('releases a marker whose saved record cannot be read', async function(){
        const s = setup(olderRow({ resume_json: '{broken', send_json: '{broken' }));
        expect((await pass(s)).result).to.equal('intent_held');
        await hourly(s, 24);
        expect(s.net.paidHeads).to.have.length(1);
    });
}

function registerFailedLookupTests(){
    const broken = {
        'the encoder is down': net => { net.encoder.getUtxos = async () => { throw new Error('down'); }; },
        'the indexer is down': net => { net.indexerCall = async () => ({ error: 'down' }); },
        'the indexer is far behind the node': net => { net.indexerLag = 61; },
        'no confirmed output shows where the chain is': net => { net.encoder.getUtxos = async () => []; }
    };
    for(const [name, breakIt] of Object.entries(broken)){
        it('never counts a lookup as empty while ' + name, async function(){
            const s = setup(olderRow());
            breakIt(s.net);
            for(let i = 0; i < 4; i++){
                expect((await pass(s)).hold).to.include({ reason: 'search_failed', nothingFoundSince: null, needsOperator: true });
                later(24);
            }
            expect(s.net.paidHeads).to.have.length(0);
        });
    }

    it('does not release on a failed lookup, even a day after the first empty one', async function(){
        const s = setup(olderRow());
        await pass(s);
        await hourly(s, 23);
        later(7);
        const getUtxos = s.net.encoder.getUtxos;
        s.net.encoder.getUtxos = async () => { throw new Error('down'); };
        expect((await pass(s)).result).to.equal('intent_held');
        s.net.encoder.getUtxos = getUtxos;
        await pass(s);
        expect(s.net.paidHeads).to.have.length(1);
    });

    it('does not release when the search state cannot be saved', async function(){
        const s = setup(olderRow());
        await pass(s);
        await hourly(s, 23);
        later(1);
        const save = s.db.updateAnchorPublishedArchiveSearch;
        s.db.updateAnchorPublishedArchiveSearch = async () => { throw new Error('db down'); };
        expect((await pass(s)).hold.reason).to.equal('search_failed');
        s.db.updateAnchorPublishedArchiveSearch = save;
        expect(s.net.paidHeads).to.have.length(0);
    });
}

function registerWaitingTests(){
    const strange = salt => signedTx(PARENT, salt);

    it('holds for as long as an unnamed transaction waits, and starts the day over once it is gone', async function(){
        const s = setup(olderRow());
        s.net.accept(strange(70));
        expect((await pass(s)).hold.reason).to.equal('maybe_in_mempool');
        later(5);
        expect((await pass(s)).hold).to.include({ reason: 'in_mempool', nothingFoundSince: null });
        s.net.drop();
        expect((await pass(s)).result, 'gone without being mined').to.equal('intent_held');
        expect((await hourly(s, 24)).result).to.equal('intent_held');
        expect(s.net.paidHeads).to.have.length(0);
        await hourly(s, 1);
        expect(s.net.paidHeads).to.have.length(1);
    });

    it('keeps the day running past another transaction of this address that is mined', async function(){
        const s = setup(olderRow());
        await pass(s);
        await hourly(s, 11);
        s.net.accept(strange(71));
        expect((await hourly(s, 1)).hold.reason).to.equal('no_identity');
        s.net.mine();
        await hourly(s, 12);
        expect(s.net.paidHeads).to.have.length(1);
    });

    it('does not rule a mined transaction out before the indexer has read its block', async function(){
        const s = setup(olderRow());
        s.net.accept(strange(72));
        await pass(s);
        s.net.mine();
        s.net.indexerLag = 1;
        expect((await pass(s)).hold.reason).to.equal('search_failed');
        expect(s.net.paidHeads).to.have.length(0);
    });

    it('holds while a transaction this hub sent for something else waits, since that may spend the head', async function(){
        const s = setup(olderRow());
        const other = strange(73);
        s.net.accept(other);
        const { pub, identity } = mkPub(s.db);
        s.net.connect(pub).notePendingConfirmation('anchor', txidOf(other), 'BTC');
        const round = mkRound(pub, identity, null, 8);
        round.signer = s.net.signer();
        await pub.publishArchive(round);
        expect(pub.getAnchorStats().archiveHold).to.include({ reason: 'maybe_in_mempool', nothingFoundSince: null });
        await hourly(s, 30);
        expect(s.net.paidHeads).to.have.length(0);
        s.net.mine();
        await pass(s);
        await hourly(s, 24);
        expect(s.net.paidHeads).to.have.length(1);
    });
}

function registerKnownTxidTests(){
    it('counts the day by the transaction itself when its id is known, across a return to the mempool', async function(){
        const head = signedTx(PARENT, 99), txid = txidOf(head);
        const s = setup(olderRow({ txid, sent_at: new Date(clock - 7 * HOUR) }));
        expect((await pass(s)).hold).to.include({ reason: 'dropped_unproven', txid });
        await hourly(s, 20);
        s.net.accept(head);
        expect((await pass(s)).hold).to.include({ reason: 'in_mempool', nothingFoundSince: null });
        s.net.drop();
        later(10);
        expect((await pass(s)).result).to.equal('intent_held');
        expect((await hourly(s, 23)).result).to.equal('intent_held');
        expect(s.net.paidHeads).to.have.length(0);
        await hourly(s, 1);
        expect(s.net.paidHeads).to.have.length(1);
    });

    it('does not hold for good on a mined transaction the indexer reads no archive from', async function(){
        const s = setup();
        s.net.fail = 'head sent';
        await pass(s, 7);
        s.net.fail = null;
        s.net.meta.clear();
        s.net.mine();
        later(7);
        expect((await pass(s)).hold.reason).to.equal('awaiting_indexer');
        s.net.tip += 100;
        await pass(s);
        expect(s.net.paidHeads).to.have.length(2);
    });
}

// A hub version without the record columns takes batch 7 over: it rewrites only the columns it knows.
function takenOver(db, extra){
    Object.assign(db.archives[0], { intent_at: new Date(clock), txid: null, sent_at: null }, extra);
}

function registerRecordTests(){
    async function armedThenTakenOver(step, extra){
        const s = setup();
        s.net.fail = step;
        await pass(s, 7);
        s.net.fail = null;
        s.net.drop();
        s.net.salt = 500;
        later(7);
        takenOver(s.db, extra);
        later(7);
        return s;
    }

    it('keeps the row and its batch number, and drops the record of another archive', async function(){
        const txid = txidOf(signedTx(PARENT, 88));
        const s = await armedThenTakenOver('signed, nothing sent', { txid, sent_at: new Date(clock) });
        expect((await pass(s)).hold).to.include({ reason: 'dropped_unproven', txid });
        expect(s.net.resent, 'the older signed bytes are not sent').to.have.length(0);
        const row = s.db.archives.find(r => r.batch_seq === 7);
        expect(row).to.include({ resume_json: null, send_json: null, txid });
        expect(row.settled_at).to.equal(null);
    });

    it('does not take an unsent mark for proof once another hub version armed the row', async function(){
        const s = setup();
        await mkPub(s.db).pub.recordArchiveIntent('regtest', 7, null, s.net.signer());
        later(7);
        takenOver(s.db);
        later(7);
        expect((await pass(s)).hold.reason).to.equal('no_identity');
        expect(s.net.paidHeads).to.have.length(0);
    });

    it('starts the day over when another hub version armed the row in between', async function(){
        const s = setup();
        s.net.fail = 'head sent';
        await pass(s, 7, { legacy: true });
        s.net.fail = null;
        s.net.drop();
        later(7);
        await pass(s);
        later(20);
        takenOver(s.db);
        later(7);
        expect((await pass(s)).hold).to.include({ reason: 'no_identity', nothingFoundSince: clock });
        expect(s.net.paidHeads).to.have.length(1);
    });
}

function registerBetweenFlushesTests(){
    const look = async ({ net, db }) => {
        const { pub } = mkPub(db);
        const signer = net.signer();
        Object.assign(net.connect(pub), { broadcastFn: signer.broadcastFn, encoder: signer.encoder });
        return pub.searchHeldArchiveHead();
    };

    it('looks between flushes and releases there, without publishing', async function(){
        const s = setup(olderRow());
        for(let i = 0; i < 24; i++){
            expect(await look(s)).to.equal('held');
            later(1);
        }
        expect(await look(s)).to.equal('released');
        expect(s.net.paidHeads).to.have.length(0);
    });

    it('leaves saved transactions and mined heads to the next flush', async function(){
        const s = setup();
        s.net.fail = 'head sent';
        await pass(s, 7);
        s.net.drop();
        later(7);
        expect(await look(s)).to.equal('held');
        expect(s.net.resent).to.have.length(0);
    });

    it('does nothing while a flush runs or the marker is still fresh', async function(){
        const s = setup(olderRow({ intent_at: new Date(clock) }));
        expect(await look(s)).to.equal(null);
        expect(s.db.archives[0].search_json).to.equal(undefined);
    });
}
