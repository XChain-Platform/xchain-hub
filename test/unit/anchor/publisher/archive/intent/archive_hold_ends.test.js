'use strict';

// Copyright © 2025-2026 Dankest, LLC
// SPDX-License-Identifier: AGPL-3.0-or-later

// A held archive head must neither hold for good nor be forgotten while it can still be
// mined. Every pass is a fresh process over the same database, on a simulated clock.

const { expect } = require('chai');
const { BLOCK, ARCHIVE_ROWS, mkDb, mkPub, mkRound, live } = require('./helpers/archive_intent_harness.js');
const { DogeNetwork, signedTx, txidOf, nodeRejects, PARENT } = require('./helpers/doge_network_sim.js');
const { getLogger } = require('../../../../../../src/observability');

const HOUR = 3600000, DAY = 24;
const STRANGER = 'cd'.repeat(32);
const realNow = Date.now;
let clock;
const later = hours => { clock += Math.round(hours * HOUR); };

function setup(...rows){
    return { net: new DogeNetwork(), db: mkDb({ rows: ARCHIVE_ROWS, archives: rows }), own: [] };
}

const olderRow = () => live({ batch_seq: 7, intent_at: new Date(clock - 7 * HOUR) });

// Try to publish batch `seq`. `s.own` are transactions this process sent for something else.
async function pass(s, { seq = 8, legacy = true } = {}){
    const { pub, identity } = mkPub(s.db);
    s.net.connect(pub);
    for(const txid of s.own) pub.notePendingConfirmation('anchor_bundle', txid, 'BTC');
    const round = mkRound(pub, identity, null, seq);
    round.crc = String(10000000 + seq);
    round.signer = s.net.signer({ legacy });
    const result = await pub.publishArchive(round).catch(error => error);
    return { result, hold: pub.getAnchorStats().archiveHold || {} };
}

// Pass every `step` hours until another head is paid for or `hours` are over; the hours it took.
async function passUntilPaid(s, hours, step, options){
    const paid = s.net.paidHeads.length;
    for(let at = 0; at <= hours; at += step){
        await pass(s, options);
        if(s.net.paidHeads.length > paid) return at;
        later(step);
    }
    return null;
}

async function lostReply(options){
    const s = setup();
    s.net.fail = 'head sent';
    await pass(s, Object.assign({ seq: 7 }, options));
    s.net.fail = null;
    later(7);
    return s;
}

describe('StateAnchorPublisher: when a held archive head lets go', function(){
    const logger = getLogger(), { warn, error } = logger;
    beforeEach(function(){ clock = realNow(); Date.now = () => clock; logger.warn = logger.error = () => {}; });
    afterEach(function(){ Date.now = realNow; Object.assign(logger, { warn, error }); });
    registerRefusalTests();
    registerRefusalMoneyTests();
    registerRefusalLookupTests();
    registerFollowedTests();
    registerStrangerTests();
    registerClockTests();
    registerStartTests();
    registerLowFeeTests();
});

// The first head's funding went out and the node refuses its reveal with `reason` for good.
async function refusedReveal(reason){
    const s = setup();
    s.net.fail = 'funding sent';
    await pass(s, { seq: 7, legacy: false });
    s.net.fail = null;
    s.net.mine();
    const refused = JSON.parse(s.db.archives[0].send_json).head;
    const accept = s.net.accept.bind(s.net);
    s.reason = reason;
    s.net.accept = hex => {
        if(s.reason && txidOf(hex) === refused) throw nodeRejects(s.reason);
        return accept(hex);
    };
    s.refused = refused;
    later(7);
    return s;
}

const saved = { legacy: false };

function registerRefusalTests(){
    for(const reason of ['MIN_RELAY_FEE', 'SCRIPT_VERIFY_FAILED', 'DUST', undefined]){
        it('archives again a day after a lasting refusal of the saved reveal (' + (reason || 'unnamed') + ')', async function(){
            const s = await refusedReveal(reason || 'x');
            if(!reason) s.net.encoder.broadcastTx = async () => { const e = nodeRejects('x'); delete e.rpcData.node_reason; throw e; };
            expect(await passUntilPaid(s, 60 * DAY, 0.25, saved)).to.equal(DAY);
        });
    }

    it('says why it holds, and that a second head may be paid for', async function(){
        const s = await refusedReveal('MIN_RELAY_FEE');
        const { hold } = await pass(s, saved);
        expect(hold).to.include({ reason: 'rebroadcast_rejected', needsOperator: true, nothingFoundSince: clock });
        const lines = [], logger = getLogger(), warn = logger.warn;
        logger.warn = line => { lines.push(String(line)); };
        try { await passUntilPaid(s, 2 * DAY, 1, saved); } finally { logger.warn = warn; }
        expect(lines.filter(line => /SECOND ARCHIVE HEAD MAY NOW BE PAID FOR/.test(line))).to.have.length(1);
    });

    for(const reason of ['SPEND_CONFLICT', 'NODE_WARMING_UP', 'RATE_LIMITED', 'MEMPOOL_FULL',
                         'MEMPOOL_MIN_FEE', 'MEMPOOL_CHAIN_TOO_LONG', 'REPLACEMENT_FEE']){
        it('never counts the passing refusal ' + reason, async function(){
            const s = await refusedReveal(reason);
            expect(await passUntilPaid(s, 3 * DAY, 1, saved)).to.equal(null);
            expect((await pass(s, saved)).hold).to.include({ reason: 'rebroadcast_refused', nothingFoundSince: null });
        });
    }
}

function registerRefusalMoneyTests(){
    it('sends the refused reveal again, and counts, on the wake between two daily flushes', async function(){
        const s = await refusedReveal('MIN_RELAY_FEE');
        const { pub } = mkPub(s.db);
        s.net.connect(pub);
        const sent = s.net.resent.length;
        expect(await pub.startArchiveRound(s.net.signer(saved), BLOCK, true)).to.equal('intent_held');
        expect(s.net.resent.slice(sent)).to.deep.equal([s.refused]);
        expect(pub.getAnchorStats().archiveHold).to.include({ reason: 'rebroadcast_rejected', nothingFoundSince: clock });
    });

    it('starts the day over when the refused reveal is accepted and drops out again', async function(){
        const s = await refusedReveal('MIN_RELAY_FEE');
        expect(await passUntilPaid(s, 23, 1, saved)).to.equal(null);
        s.reason = null;
        expect((await pass(s, saved)).hold).to.include({ reason: 'rebroadcast', nothingFoundSince: null });
        s.net.drop();
        s.reason = 'MIN_RELAY_FEE';
        later(1);
        expect(await passUntilPaid(s, 60 * DAY, 1, saved)).to.equal(DAY);
    });

    it('starts the day over when the refused reveal is seen waiting', async function(){
        const s = await refusedReveal('MIN_RELAY_FEE');
        expect(await passUntilPaid(s, 23, 1, saved)).to.equal(null);
        s.net.mempool.set(s.refused, JSON.parse(s.db.archives[0].send_json).txs[1]);
        expect((await pass(s, saved)).hold).to.include({ reason: 'in_mempool', nothingFoundSince: null });
        s.net.drop();
        later(1);
        expect(await passUntilPaid(s, 60 * DAY, 1, saved)).to.equal(DAY);
    });

    it('starts the day over when a reorg takes the refused reveal out of the chain', async function(){
        const s = await refusedReveal('MIN_RELAY_FEE');
        expect(await passUntilPaid(s, 23, 1, saved)).to.equal(null);
        s.net.chain.add(s.refused);
        expect((await pass(s, saved)).hold).to.include({ reason: 'awaiting_indexer', nothingFoundSince: null });
        s.net.chain.delete(s.refused);
        later(1);
        expect(await passUntilPaid(s, 60 * DAY, 1, saved)).to.equal(DAY);
    });
}

function registerRefusalLookupTests(){
    for(const [where, put] of Object.entries({
        'mempool': (s, hex) => s.net.mempool.set(s.refused, hex), 'chain': s => s.net.chain.add(s.refused)
    })){
        it('does not release when the refused reveal reached the ' + where + ' during that very pass', async function(){
            const s = await refusedReveal('MIN_RELAY_FEE');
            expect(await passUntilPaid(s, 23, 1, saved)).to.equal(null);
            const hex = JSON.parse(s.db.archives[0].send_json).txs[1], send = s.net.encoder.broadcastTx;
            s.net.encoder.broadcastTx = async tx => { put(s, hex); return send(tx); };
            expect((await pass(s, saved)).result).to.equal('intent_held');
            expect(s.net.paidHeads).to.have.length(0);
        });
    }

    it('does not count a refusal while chain and mempool cannot be read', async function(){
        const s = await refusedReveal('MIN_RELAY_FEE');
        const status = s.net.encoder.getTxStatus, send = s.net.encoder.broadcastTx;
        s.net.encoder.broadcastTx = async hex => {
            s.net.encoder.getTxStatus = async () => { throw new Error('indeterminate, retry'); };
            return send(hex);
        };
        for(let i = 0; i < 30; i++){
            s.net.encoder.getTxStatus = status;
            expect((await pass(s, saved)).hold).to.include({ reason: 'status_unreadable', nothingFoundSince: null });
            later(1);
        }
        expect(s.net.paidHeads).to.have.length(0);
    });
}

// List outputs as the tracker does: one spent by another waiting transaction is left out.
function hideSpentChange(net){
    const all = net.utxos.bind(net), parentOf = hex => Buffer.from(hex.slice(10, 74), 'hex').reverse().toString('hex');
    net.utxos = () => {
        const spent = new Set(Array.from(net.mempool.values()).map(parentOf));
        return all().filter(u => u.confirmations > 0 || !spent.has(u.txid));
    };
}

// The hub's own bundle spends the change of the lost head before the first lookup.
async function changeSpentByOwnBundle(){
    const s = await lostReply();
    hideSpentChange(s.net);
    const child = signedTx(s.net.paidHeads[0], 777);
    s.net.accept(child);
    s.own.push(txidOf(child));
    return Object.assign(s, { child: txidOf(child) });
}

function registerFollowedTests(){
    it('keeps following a waiting head whose change is no longer listed', async function(){
        const s = await lostReply();
        await pass(s);
        s.net.hideChange = true;
        expect(await passUntilPaid(s, 60 * DAY, 3)).to.equal(null);
        s.net.mine();
        await pass(s);
        expect(s.net.heads).to.have.length(1);
    });

    it('holds while this hub\'s own bundle spends the change of the lost head', async function(){
        const s = await changeSpentByOwnBundle();
        expect((await pass(s)).hold).to.include({ reason: 'maybe_in_mempool' });
        expect(await passUntilPaid(s, 60 * DAY, 3)).to.equal(null);
    });

    it('finds the head again when that own bundle drops out, even after a restart', async function(){
        const s = await changeSpentByOwnBundle();
        expect(await passUntilPaid(s, 5, 1)).to.equal(null);
        s.own.length = 0;
        expect((await pass(s)).hold.reason, 'the bundle is still known as an own one').to.equal('maybe_in_mempool');
        s.net.mempool.delete(s.child);
        const listing = s.net.utxos;
        s.net.utxos = () => listing().filter(u => u.confirmations > 0);
        expect((await pass(s)).hold.reason).to.equal('maybe_in_mempool');
        await pass(s);
        s.net.utxos = listing;
        later(1);
        expect(await passUntilPaid(s, 60 * DAY, 1)).to.equal(null);
        expect((await pass(s)).hold.reason).to.equal('in_mempool');
    });

    it('lets go a day after everything it followed is gone', async function(){
        const s = await changeSpentByOwnBundle();
        await pass(s);
        s.net.drop();
        later(1);
        expect(await passUntilPaid(s, 60 * DAY, 0.25)).to.be.within(DAY, DAY + 3);
    });
}

function registerStrangerTests(){
    it('is delayed once, not for good, by strangers who keep a payment waiting', async function(){
        const s = setup(olderRow());
        let at = 0, sent = 0;
        for(; at < 60 * DAY && s.net.paidHeads.length === 0; at++){
            if(at % (14 * DAY) === 0){ s.net.drop(); s.net.accept(signedTx(STRANGER, 1000 + sent++)); }
            await pass(s);
            later(1);
        }
        expect(sent, 'the second payment holds nothing').to.equal(2);
        expect(at).to.be.within(15 * DAY, 15 * DAY + 2);
    });

    it('does not start the day over for a payment first seen after the first lookup', async function(){
        const s = setup(olderRow());
        await pass(s);
        s.net.accept(signedTx(STRANGER, 5));
        later(1);
        expect(await passUntilPaid(s, 60 * DAY, 1)).to.equal(23);
    });

    it('still finds a head sent before the first lookup among such payments', async function(){
        const s = await lostReply();
        for(let i = 0; i < 40; i++){
            s.net.accept(signedTx(STRANGER, 2000 + i));
            expect((await pass(s)).result).to.equal('intent_held');
            later(1);
        }
        s.net.mine();
        await pass(s);
        expect(s.net.heads).to.have.length(1);
    });
}

function registerClockTests(){
    it('releases after 24 hours at the hub\'s own 15 minute rhythm', async function(){
        expect(await passUntilPaid(setup(olderRow()), 60 * DAY, 0.25)).to.equal(DAY);
    });

    it('does not release early on a clock step or after the hub was off', async function(){
        const s = setup(olderRow());
        await pass(s);
        later(40);
        expect((await pass(s)).result).to.equal('intent_held');
        expect(await passUntilPaid(s, 60 * DAY, 0.25)).to.equal(23);
    });

    it('goes on counting after a clock step back', async function(){
        const s = setup(olderRow());
        expect(await passUntilPaid(s, 12, 1)).to.equal(null);
        later(-5);
        const { hold } = await pass(s);
        expect(hold.nothingFoundSince).to.be.at.most(clock);
        later(1);
        expect(await passUntilPaid(s, 60 * DAY, 1)).to.equal(11);
    });

    for(const [step, days] of [[6, 6], [24, 24]]){
        it('still releases at one lookup every ' + step + ' hours, after ' + days + ' days', async function(){
            expect(await passUntilPaid(setup(olderRow()), 60 * DAY, step)).to.equal(days * DAY);
        });
    }

    it('counts lookups seconds apart by the seconds between them', async function(){
        const s = setup(olderRow());
        for(let i = 0; i < 40; i++){ await pass(s); clock += 1000; }
        expect(s.net.paidHeads).to.have.length(0);
    });
}

// The errors one start of a hub with these settings logs.
async function startErrors({ address = 'Dpub1', encoder = {}, indexer = 'http://indexer.invalid', broadcast = async () => ({}) }){
    const { pub } = mkPub(mkDb({ rows: ARCHIVE_ROWS }));
    pub.dogeAddress = address;
    pub.encoder = encoder;
    pub.indexers = { DOGE: { url: indexer } };
    pub.broadcastFn = broadcast;
    pub.seedArchiveSeqFloor = async () => {};
    pub.startFlushTimers = () => {};
    const lines = [], logger = getLogger(), error = logger.error;
    logger.error = line => { lines.push(String(line)); };
    try { await pub.start(); } finally { logger.error = error; await pub.stop(); }
    return lines;
}

function registerStartTests(){
    for(const [name, settings] of Object.entries({
        DOGE_ENCODER_URL: { encoder: null }, DOGE_ADDRESS: { address: '' }, DOGE_INDEXER_URL: { indexer: '' }
    })){
        it('names ' + name + ' once at start when a signer module is wired without it', async function(){
            const lines = await startErrors(settings);
            expect(lines).to.have.length(1);
            expect(lines[0]).to.include(name);
        });
    }

    it('names every missing setting in one line, and none when all are there or no module is wired', async function(){
        const lines = await startErrors({ encoder: null, address: '', indexer: '' });
        expect(lines).to.have.length(1);
        expect(lines[0]).to.include('DOGE_ADDRESS, DOGE_ENCODER_URL, DOGE_INDEXER_URL');
        expect(await startErrors({})).to.deep.equal([]);
        expect(await startErrors({ encoder: null, broadcast: null })).to.deep.equal([]);
    });
}

function registerLowFeeTests(){
    it('holds a saved head that keeps waiting, and says that a low fee can be why', async function(){
        const s = await lostReply(saved);
        const lines = [], logger = getLogger(), warn = logger.warn;
        logger.warn = line => { lines.push(String(line)); };
        try { expect(await passUntilPaid(s, 60 * DAY, 6, saved)).to.equal(null); } finally { logger.warn = warn; }
        const held = lines.filter(line => /ARCHIVE_HEAD_UNRESOLVED/.test(line));
        expect(held).to.have.length(241);
        expect(held[0]).to.include('fee').and.include(s.net.paidHeads[0]);
    });
}
