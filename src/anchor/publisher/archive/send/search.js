/*********************************************************************
 * Copyright © 2025-2026 Dankest, LLC
 * SPDX-License-Identifier: AGPL-3.0-or-later
 * XChain Hub - looking for an archive head whose signed bytes were not saved
 *
 * Without the signed transaction there is no proof that a lost head can never
 * confirm, only evidence. The hub keeps looking on chain and in the mempool, and
 * lets a new head go out after a full day in which every completed lookup found
 * nothing. The day is kept on the marker row, so a restart continues it. A lookup
 * that fails, or that cannot rule a transaction out, never counts as "nothing".
 * Saved bytes the node refuses for a lasting reason, or because the transaction they
 * spend is gone, are counted the same way (resolve.js).
 ********************************************************************/

'use strict';

const { summarizeUtxoConfirmations } = require('../../../../lib/utxo_balance.js');
const { getLogger } = require('../../../../observability');
const logger = getLogger();

const SEARCH_VERSION = 1;
const NOTHING_FOUND_MS = 24 * 3600000;
// The most one lookup adds to that day. A clock step, or time the hub was off, is not time
// in which it looked.
const MAX_COUNTED_MS = 3600000;
// How long new listings are taken in after an own transaction vanished: the list of outputs
// can trail the mempool the transaction was missed in.
const RELIST_MS = 3600000;
// The DOGE indexer may trail the node by this many blocks (about an hour) and still answer
// for the chain. Further behind, a mined head could be missing from its answer.
const INDEXER_LAG_BLOCKS = 60;
// Broadcast kinds of the publisher's own watch list that may be the lost head itself.
const ARCHIVE_KINDS = ['archive_head', 'archive_chunk'];

const TXID_RE = /^[0-9a-f]{64}$/;

function txidList(value){
    return (Array.isArray(value) ? value : []).filter(txid => TXID_RE.test(txid));
}

// The search so far.
//   since    first of the lookups in a row that found nothing, null when the last did not
//   counted  milliseconds those lookups add up to
//   last     time of the last completed lookup
//   openedAt since when unconfirmed transactions are taken in as possible heads, null once
//            that is over; 0 before the first completed lookup
//   waiting  the ones still to be ruled out, and `own`: those the hub sent for something else
//   parentGone  the last lookup missed a transaction that the saved bytes spend
function readSearch(marker){
    let saved = marker && marker.search_json;
    try { if(typeof saved === 'string') saved = JSON.parse(saved); } catch(_e){ saved = null; }
    if(!saved || Number(saved.v) !== SEARCH_VERSION) saved = {};
    const time = value => (Number.isSafeInteger(value) && value > 0 ? value : null);
    const since = time(saved.since);
    return {
        since, counted: since === null ? 0 : time(saved.counted) || 0, last: time(saved.last),
        openedAt: saved.openedAt === null ? null : time(saved.openedAt) || 0,
        waiting: txidList(saved.waiting), own: txidList(saved.own),
        parentGone: saved.parentGone === true
    };
}

async function txStatus(encoder, txid){
    const answer = await encoder.getTxStatus(txid);
    const status = answer && answer.status;
    if(!['mempool', 'chain', 'unknown'].includes(status))
        throw new Error('encoder gave no usable status for ' + txid);
    return status;
}

async function txStatuses(encoder, txids){
    const statuses = [];
    for(const txid of txids) statuses.push(await txStatus(encoder, txid));
    return statuses;
}

async function blockHeightOf(encoder, txid){
    const block = await encoder.getTxBlock(txid);
    const height = Number(block && block.block_height);
    if(!block || block.block_height == null || !Number.isSafeInteger(height) || height < 0)
        throw new Error('encoder gave no block for ' + txid);
    return height;
}

const searchMethods = {

    // One lookup for a head without saved bytes. Holds, unless this lookup completes a full
    // day of finding nothing. `txid` is set when the broadcast returned one, `readHead`
    // when the marker also names the content to look for.
    async searchForUnsavedHead(marker, encoder, { txid, reason, readHead, detail }){
        let look;
        try {
            look = txid ? await this.lookForHeadByTxid(encoder, txid)
                        : await this.lookForHeadByAddress(marker, encoder, readHead);
        } catch(error){
            return this.holdArchiveIntent(marker, 'search_failed', txid, error && error.message);
        }
        if(look.mined) return this.releaseArchiveIntent(marker, look.mined);
        const note = [detail, look.detail].filter(Boolean).join('; ') || null;
        if(look.kind === 'nothing') return this.countEmptyLookup(marker, { txid, reason, detail: note, follow: look.follow });
        try { await this.saveArchiveSearch(marker, look.kind, look.follow); }
        catch(error){ return this.holdArchiveIntent(marker, 'search_failed', txid, 'could not save it: ' + error.message); }
        if(look.kind === 'found') return this.holdArchiveIntent(marker, 'in_mempool', look.txid || txid, note);
        if(look.kind === 'indexing') return this.settleMinedHead(marker, encoder, txid, readHead);
        if(look.kind === 'unsure') return this.holdArchiveIntent(marker, 'maybe_in_mempool', txid, note);
        return this.holdArchiveIntent(marker, reason, txid, note);
    },

    // Count one completed lookup that found the head neither on chain nor in the mempool.
    // Releases when that completes the day, holds with `reason` until then.
    async countEmptyLookup(marker, { txid, reason, detail, follow }){
        try { await this.saveArchiveSearch(marker, 'nothing', follow); }
        catch(error){ return this.holdArchiveIntent(marker, 'search_failed', txid, 'could not save it: ' + error.message); }
        if(readSearch(marker).counted >= NOTHING_FOUND_MS) return this.releaseUnfoundHead(marker, txid);
        return this.holdArchiveIntent(marker, reason, txid, detail);
    },

    // Hold because the head was seen after all: a day that was running starts over.
    async holdSeenHead(marker, reason, txid, detail){
        try { if(readSearch(marker).since !== null) await this.saveArchiveSearch(marker, 'found'); }
        catch(error){ return this.holdArchiveIntent(marker, 'search_failed', txid, 'could not save it: ' + error.message); }
        return this.holdArchiveIntent(marker, reason, txid, detail);
    },

    // The day after one more completed lookup. An unsure one adds nothing and ends nothing.
    nextSearchDay(marker, kind){
        const { since, counted, last } = readSearch(marker), now = Date.now();
        if(kind === 'unsure') return { since, counted };
        if(kind !== 'nothing') return { since: null, counted: 0 };
        if(since === null) return { since: now, counted: 0 };
        const passed = last === null ? 0 : now - last;
        return { since: Math.min(since, now), counted: counted + Math.min(Math.max(passed, 0), MAX_COUNTED_MS) };
    },

    async lookForHeadByTxid(encoder, txid){
        if(!encoder || typeof encoder.getTxStatus !== 'function')
            throw new Error('no DOGE encoder is configured to look its transaction up');
        const status = await txStatus(encoder, txid);
        if(status === 'mempool') return { kind: 'found', txid };
        return { kind: status === 'chain' ? 'indexing' : 'nothing' };
    },

    // No txid: ask what is unconfirmed at the publisher address and what the DOGE indexer
    // has read from it. The head was sent hours before the first lookup, so what that lookup
    // lists may be the head or, for the hub's own transactions, may spend its change and hide
    // it. Those are followed until mined (and read as something else) or gone; a payment first
    // listed later is neither, so nobody can prolong the search by sending one.
    async lookForHeadByAddress(marker, encoder, readHead){
        for(const method of ['getUtxos', 'getTxStatus', 'getTxBlock'])
            if(!this.dogeAddress || !encoder || typeof encoder[method] !== 'function')
                throw new Error('no DOGE address and encoder are configured to look for it');
        const utxos = await encoder.getUtxos(this.dogeAddress);
        const summary = summarizeUtxoConfirmations(utxos, 1);
        if(!summary.known) throw new Error('the encoder reports no confirmed output to measure the chain by');
        const unconfirmed = Array.from(summary.byTxid).filter(([, depth]) => depth < 1).map(([txid]) => txid);
        const search = readSearch(marker);
        const earlier = await this.followWaitingTxids(encoder, search);
        await this.requireIndexerCaughtUp(encoder, summary, earlier.minedAt);
        const mined = await this.readMinedHead(marker, readHead);
        if(mined) return mined;
        const follow = this.nextFollowed(search, earlier, unconfirmed);
        if(earlier.found) return { kind: 'found', txid: earlier.found, follow };
        if(earlier.lost) return { kind: 'lost', follow, detail: earlier.lost + ' left the mempool unmined' };
        if(follow.waiting.length)
            return { kind: 'unsure', follow, detail: 'unconfirmed at the publisher address: ' + follow.waiting.slice(0, 5).join(', ') };
        if(follow.openedAt !== null)
            return { kind: 'unsure', follow, detail: 'an own transaction left the mempool unmined, so its inputs are looked for' };
        return { kind: 'nothing', follow, detail: 'nothing unconfirmed at the publisher address that may be it' };
    },

    // Where the followed transactions are now. One the hub sent for something else is not the
    // head, so it counts as neither found nor lost, but while it waits the head may too.
    async followWaitingTxids(encoder, { waiting, own }){
        const out = { found: null, lost: null, ownLost: false, minedAt: -1, waiting: [] };
        for(const txid of waiting){
            const status = await txStatus(encoder, txid), other = own.includes(txid);
            if(status === 'mempool') out.waiting.push(txid);
            if(status === 'mempool' && !other) out.found = txid;
            else if(status === 'unknown' && other) out.ownLost = true;
            else if(status === 'unknown') out.lost = txid;
            else if(status === 'chain') out.minedAt = Math.max(out.minedAt, await blockHeightOf(encoder, txid));
        }
        return out;
    },

    // What the next lookup follows. An own transaction that vanished unmined may have hidden
    // the head by spending its change, so listings are taken in again for a while.
    nextFollowed(search, earlier, unconfirmed){
        const now = Date.now(), openedAt = earlier.ownLost ? now : search.openedAt;
        const listed = openedAt === null ? [] : unconfirmed.filter(txid => TXID_RE.test(txid));
        const waiting = Array.from(new Set(earlier.waiting.concat(listed)));
        const over = openedAt === null || now - openedAt >= RELIST_MS;
        return {
            waiting, own: waiting.filter(txid => search.own.includes(txid) || this.isOtherPublish(txid)),
            openedAt: over ? null : Math.min(openedAt, now)
        };
    },

    // The indexer's "no such head" only counts when it has read the chain up to about the
    // node's tip, and past every block that holds a transaction still to be ruled out.
    async requireIndexerCaughtUp(encoder, summary, minedAt){
        const confirmed = Array.from(summary.byTxid).find(([, depth]) => depth >= 1);
        if(!confirmed) throw new Error('no confirmed output at the publisher address to measure the chain by');
        const nodeTip = await blockHeightOf(encoder, confirmed[0]) + confirmed[1] - 1;
        const tip = await this.readAnchorStampSweepTip();
        if(tip === null) throw new Error('the DOGE indexer gave no block height');
        if(tip < nodeTip - INDEXER_LAG_BLOCKS || tip < minedAt)
            throw new Error('the DOGE indexer is at block ' + tip + ' of ' + Math.max(nodeTip, minedAt));
    },

    // What the chain holds for this marker, or null for nothing. The content is asked for
    // again after this address's own history, so a head read in between is not missed.
    async readMinedHead(marker, readHead){
        const history = await this.ownArchiveHeadOutcome(marker);
        if(history.kind === 'unknown') throw new Error('the DOGE indexer could not answer');
        if(!readHead) return history.kind === 'mined' ? { mined: history.why } : null;
        if(await readHead()) return { kind: 'indexing' };
        return history.kind === 'mined' && history.same
            ? { mined: 'another head with its batch number is mined' } : null;
    },

    // Is this unconfirmed transaction one the hub knows it sent for something else?
    isOtherPublish(txid){
        const own = this._pendingConfirmations && this._pendingConfirmations.get(txid);
        if(own) return !ARCHIVE_KINDS.includes(own.kind);
        const oracle = this.hub && this.hub.oraclePublisher && this.hub.oraclePublisher._pendingConfirmations;
        return !!(oracle && typeof oracle.has === 'function' && oracle.has(txid));
    },

    // Save what one completed lookup of this `kind` leaves behind. The marker changes only
    // once the row has.
    async saveArchiveSearch(marker, kind, follow){
        const search = JSON.stringify({ v: SEARCH_VERSION, ...this.nextSearchDay(marker, kind), last: Date.now(), ...follow });
        await this.db.updateAnchorPublishedArchiveSearch(search, String(marker.network), Number(marker.batch_seq));
        marker.search_json = search;
    },

    // A full day of looking found nothing, which is not proof. Older markers that name no
    // transaction either were covered by the same lookups, so they do not each add a day.
    async releaseUnfoundHead(marker, txid){
        if(!txid) await this.db.closeOlderUnnamedAnchorPublishedArchives(
            String(marker.network), Number(marker.batch_seq));
        return this.releaseArchiveIntent(marker, 'no completed lookup has found its head on chain or in the ' +
            'mempool for 24 hours. A SECOND ARCHIVE HEAD MAY NOW BE PAID FOR: if the first one still confirms, ' +
            'both were paid' + (txid ? '; first txid ' + txid : ''));
    },

    // The head's transaction is mined. Without a saved content key that settles it. With one,
    // the next flush finishes the round once the indexer has read the block; if the block is
    // buried and was read without yielding that content, no archive came out of it.
    async settleMinedHead(marker, encoder, txid, readHead){
        if(!readHead) return this.releaseArchiveIntent(marker, 'its head ' + txid + ' is mined');
        let detail = null;
        try {
            if(txid && typeof encoder.getTxBlock === 'function'){
                const height = await blockHeightOf(encoder, txid);
                const tip = await this.readAnchorStampSweepTip();
                if(tip !== null && tip - height >= Number(this.dogeConfirmations) && !(await readHead()))
                    return this.releaseArchiveIntent(marker, 'its head ' + txid +
                        ' is mined and buried, and the DOGE indexer read no such archive from it');
            }
        } catch(error){ detail = error && error.message; }
        return this.holdSeenHead(marker, 'awaiting_indexer', txid, detail);
    },

    // A lost archive reply is settled by looking the archive up. A signer module can publish
    // without the settings that lookup needs, so say at start what is missing.
    warnIfHeadsCannotBeLookedUp(){
        const signer = this.resolveSigner(), indexer = this.indexers && this.indexers.DOGE;
        if(!signer.broadcastFn) return;
        const missing = [[this.dogeAddress, 'DOGE_ADDRESS'], [signer.encoder, 'DOGE_ENCODER_URL'],
                         [indexer && indexer.url, 'DOGE_INDEXER_URL']].filter(([value]) => !value).map(([, name]) => name);
        if(missing.length)
            logger.error('StateAnchorPublisher: a signer module is wired but the hub itself has no ' + missing.join(', ') +
                '. Publishing works, but if the reply to one archive send is lost the hub cannot look that archive up, ' +
                'and may publish no new archive until this is set');
    },

    // Between flushes, look again for a held head that has no saved bytes. Read only on
    // chain: finishing a mined head, or sending anything again, is left to the next flush.
    async searchHeldArchiveHead(){
        if(!this.db || this._flushing || this._archiveRound || this._archivePublishing) return null;
        const marker = await this.getLiveArchiveIntent(this.network);
        if(!marker || this.anchorIntentHolds(marker)) return null;
        return this.resumeArchiveIntent(marker, this.resolveSigner(), { lookOnly: true });
    },

    searchHeldArchiveHeadQuietly(){
        return this.searchHeldArchiveHead().catch(error => {
            logger.warn('StateAnchorPublisher: could not look for the held archive head: ' + (error && error.message));
            return null;
        });
    }
};

module.exports = { searchMethods, readSearch, txStatus, txStatuses };
