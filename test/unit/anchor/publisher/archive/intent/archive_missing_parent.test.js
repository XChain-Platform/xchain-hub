'use strict';

// Copyright © 2025-2026 Dankest, LLC
// SPDX-License-Identifier: AGPL-3.0-or-later

// A saved archive transaction whose input comes from a transaction that vanished can not be
// sent again. Every pass is a fresh process over the same database, on a simulated clock.

const { expect } = require('chai');
const { ARCHIVE_ROWS, mkDb, mkPub, mkRound } = require('./helpers/archive_intent_harness.js');
const { DogeNetwork, signedTx, txidOf, nodeRejects, PARENT } = require('./helpers/doge_network_sim.js');
const { getLogger } = require('../../../../../../src/observability');

const HOUR = 3600000, DAY = 24;
const INPUTS = 'INPUTS_MISSING_OR_SPENT';
const realNow = Date.now;
let clock;
const later = hours => { clock += Math.round(hours * HOUR); };

// Try to publish batch `seq`; `pub` keeps one process running across passes.
async function pass(s, { seq = 8, pub } = {}){
    const made = mkPub(s.db);
    pub = pub || s.net.connect(made.pub);
    const round = mkRound(pub, made.identity, null, seq);
    round.crc = String(10000000 + seq);
    round.signer = s.net.signer();
    const result = await pub.publishArchive(round).catch(error => error);
    return { result, hold: pub.getAnchorStats().archiveHold || {} };
}

// Pass every `step` hours until a new head is paid for or `hours` are over; the hours it took.
async function passUntilPaid(s, hours, step, options){
    const paid = s.net.paidHeads.length;
    for(let at = 0; at <= hours; at += step){
        await pass(s, options);
        if(s.net.paidHeads.length > paid) return at;
        later(step);
    }
    return null;
}

// A head whose funding transaction left the mempool. The node refuses the saved bytes in
// `s.refuse` (txid to reason); a new head spends other coins and is taken.
async function lostHead(){
    const s = { net: new DogeNetwork(), db: mkDb({ rows: ARCHIVE_ROWS }), refuse: new Map() };
    s.net.fail = 'funding sent';
    await pass(s, { seq: 7 });
    s.net.fail = null;
    s.net.drop();
    const saved = JSON.parse(s.db.archives[0].send_json);
    Object.assign(s, { hex: saved.txs, funding: txidOf(saved.txs[0]), head: saved.head });
    const accept = s.net.accept.bind(s.net);
    s.net.accept = hex => {
        if(s.refuse.has(txidOf(hex))) throw nodeRejects(s.refuse.get(txidOf(hex)));
        return accept(hex);
    };
    later(7);
    return s;
}

// The transaction the funding spends is gone from chain and mempool.
async function parentGone(){
    const s = await lostHead();
    s.net.chain.delete(PARENT);
    s.refuse.set(s.funding, INPUTS);
    return s;
}

describe('StateAnchorPublisher: a held archive head whose input has vanished', function(){
    const logger = getLogger(), { warn, error } = logger;
    beforeEach(function(){ clock = realNow(); Date.now = () => clock; logger.warn = logger.error = () => {}; });
    afterEach(function(){ Date.now = realNow; Object.assign(logger, { warn, error }); });
    registerReleaseTests();
    registerStartOverTests();
    registerHoldTests();
    registerBurialTests();
});

function registerReleaseTests(){
    for(const [step, hours] of [[0.25, DAY], [1, DAY], [6, 6 * DAY]]){
        it('archives again after ' + hours + ' hours at one pass every ' + step + ' hours', async function(){
            expect(await passUntilPaid(await parentGone(), 60 * DAY, step)).to.equal(hours);
        });
    }

    it('says since when nothing is found, and that a second head may be paid for', async function(){
        const s = await parentGone();
        expect((await pass(s)).hold).to.include({ reason: 'inputs_unproven', needsOperator: false, nothingFoundSince: clock });
        const lines = [], logger = getLogger(), warn = logger.warn;
        logger.warn = line => { lines.push(String(line)); };
        try { await passUntilPaid(s, 2 * DAY, 1); } finally { logger.warn = warn; }
        expect(lines.find(line => /ARCHIVE_HEAD_UNRESOLVED/.test(line))).to.include('24 hours');
        expect(lines.filter(line => /SECOND ARCHIVE HEAD MAY NOW BE PAID FOR/.test(line))).to.have.length(1);
    });

    it('also counts for a saved reveal alone, whose funding is not saved', async function(){
        const s = await lostHead();
        s.db.archives[0].send_json = JSON.stringify({ v: 1, head: s.head, txs: [s.hex[1]] });
        s.refuse.set(s.head, INPUTS);
        expect(await passUntilPaid(s, 60 * DAY, 1)).to.equal(DAY);
    });

    it('goes on with the same day when the refusal turns into a lasting one', async function(){
        const s = await parentGone();
        expect(await passUntilPaid(s, 11, 1)).to.equal(null);
        s.refuse.set(s.funding, 'DUST');
        expect((await pass(s)).hold.reason).to.equal('rebroadcast_rejected');
        expect(await passUntilPaid(s, 60 * DAY, 1)).to.equal(12);
    });
}

// For 23 hours nothing is found, then `seen` holds for one pass, then all is gone again.
async function seenOnce(seen, reason){
    const s = await parentGone();
    expect(await passUntilPaid(s, 22, 1)).to.equal(null);
    await seen(s);
    expect((await pass(s)).hold).to.include({ reason, nothingFoundSince: null });
    s.net.drop();
    for(const txid of [PARENT, s.funding, s.head]) s.net.chain.delete(txid);
    s.refuse.set(s.funding, INPUTS);
    later(1);
    expect(await passUntilPaid(s, 60 * DAY, 1)).to.equal(DAY);
}

function registerStartOverTests(){
    const waiting = (s, txid, hex) => s.net.mempool.set(txid, hex || '00');
    for(const [what, reason, seen] of [
        ['the head is seen waiting', 'in_mempool', s => waiting(s, s.head, s.hex[1])],
        ['the head is mined', 'awaiting_indexer', s => s.net.chain.add(s.head)],
        ['its parent is seen waiting', 'inputs_unproven', s => waiting(s, PARENT)],
        ['its parent is mined and the input is spent by another transaction', 'inputs_spent_shallow', s => s.net.chain.add(PARENT)],
        ['its parent is back and the node accepts it again', 'rebroadcast', s => { s.net.chain.add(PARENT); s.refuse.clear(); }],
        ['its parent is back but another waiting transaction spends it', 'rebroadcast_refused',
            s => { waiting(s, PARENT); s.refuse.set(s.funding, 'SPEND_CONFLICT'); }],
        ['its parent is back but the mempool wants a higher fee', 'rebroadcast_refused',
            s => { s.net.chain.add(PARENT); s.refuse.set(s.funding, 'MEMPOOL_MIN_FEE'); }]
    ]){
        it('starts the day over when ' + what, () => seenOnce(seen, reason));
    }

    it('notices a returning parent after a lasting refusal was counted in between', async function(){
        const s = await parentGone();
        expect(await passUntilPaid(s, 20, 1)).to.equal(null);
        s.refuse.set(s.funding, 'DUST');
        await pass(s);
        later(1);
        s.net.chain.add(PARENT);
        expect((await pass(s)).hold).to.include({ reason: 'rebroadcast_rejected', nothingFoundSince: clock });
        expect(await passUntilPaid(s, 60 * DAY, 1)).to.equal(DAY);
    });
}

function registerHoldTests(){
    it('holds for as long as the parent waits unconfirmed', async function(){
        const s = await parentGone();
        s.net.mempool.set(PARENT, '00');
        expect(await passUntilPaid(s, 60 * DAY, 3)).to.equal(null);
        expect((await pass(s)).hold).to.include({ reason: 'inputs_unproven', nothingFoundSince: null });
    });

    it('does not release when the transaction arrives during that very pass', async function(){
        const s = await parentGone();
        expect(await passUntilPaid(s, 23, 1)).to.equal(null);
        const send = s.net.encoder.broadcastTx;
        s.net.encoder.broadcastTx = async hex => { s.net.mempool.set(s.funding, s.hex[0]); return send(hex); };
        expect((await pass(s)).hold).to.include({ reason: 'inputs_unproven', nothingFoundSince: null });
        expect(s.net.paidHeads).to.have.length(0);
    });

    it('does not count a pass in which chain and mempool cannot be read after the refusal', async function(){
        const s = await parentGone();
        const status = s.net.encoder.getTxStatus, send = s.net.encoder.broadcastTx;
        s.net.encoder.broadcastTx = async hex => {
            s.net.encoder.getTxStatus = async () => { throw new Error('indeterminate, retry'); };
            return send(hex);
        };
        for(let i = 0; i < 30; i++){
            s.net.encoder.getTxStatus = status;
            expect((await pass(s)).hold).to.include({ reason: 'status_unreadable', nothingFoundSince: null });
            later(1);
        }
        expect(s.net.paidHeads).to.have.length(0);
    });

    it('does not count a pass in which the funding was accepted and only the reveal refused', async function(){
        const s = await lostHead();
        s.refuse.set(s.head, INPUTS);
        const send = s.net.encoder.broadcastTx;
        s.net.encoder.broadcastTx = async hex => {
            if(txidOf(hex) === s.head) s.net.drop();
            return send(hex);
        };
        expect(await passUntilPaid(s, 3 * DAY, 1)).to.equal(null);
        expect((await pass(s)).hold).to.include({ reason: 'inputs_unproven', nothingFoundSince: null });
    });
}

function registerBurialTests(){
    async function spentInput(){
        const s = await lostHead();
        s.refuse.set(s.funding, INPUTS);
        s.pub = s.net.connect(mkPub(s.db).pub);
        s.pub.dogeConfirmations = 6;
        return s;
    }

    it('never lets the day replace the burial of a spend by another transaction', async function(){
        const s = await spentInput();
        expect(await passUntilPaid(s, 60 * DAY, 3, { pub: s.pub })).to.equal(null);
        expect((await pass(s, { pub: s.pub })).hold).to.include({ reason: 'inputs_spent_shallow', nothingFoundSince: null });
    });

    it('releases once that spend is buried, without waiting a day', async function(){
        const s = await spentInput();
        await pass(s, { pub: s.pub });
        s.net.tip += 6;
        later(1);
        await pass(s, { pub: s.pub });
        expect(s.net.paidHeads).to.have.length(1);
    });

    it('starts the burial over when the parent of the spent input vanishes in between', async function(){
        const s = await spentInput();
        await pass(s, { pub: s.pub });
        s.net.chain.delete(PARENT);
        await pass(s, { pub: s.pub });
        s.net.chain.add(PARENT);
        s.net.tip += 6;
        expect((await pass(s, { pub: s.pub })).hold.reason).to.equal('inputs_spent_shallow');
        expect(s.net.paidHeads).to.have.length(0);
    });
}
