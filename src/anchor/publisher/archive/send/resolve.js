/*********************************************************************
 * Copyright © 2025-2026 Dankest, LLC
 * SPDX-License-Identifier: AGPL-3.0-or-later
 * XChain Hub - settling an archive head whose send was never confirmed
 *
 * An expired intent with no mined head is not proof that nothing was sent: the
 * transaction may be waiting in the DOGE mempool. Four findings release the network
 * for a new head: the hub stopped before anything was sent, the old head is mined, a
 * later head from this address already replaced it, or an input of it was spent by
 * another confirmed transaction. A head whose signed bytes were not saved, or are
 * refused by the node for a lasting reason or because the transaction they spend is
 * gone, is also released after a day of finding it nowhere (search.js). Everything
 * else holds, is counted, and is logged on every pass. That includes a head whose fee
 * is too low to be mined: it can still confirm.
 ********************************************************************/

'use strict';

const { isAlreadyKnownTx, isNodeRejectedTx } = require('../../../../lib/guards/idempotent_broadcast.js');
const { readArchiveSeqFloorOutcome } = require('../seq/seq_floor_seed.js');
const { readSendIdentity } = require('./signed_identity.js');
const { searchMethods, readSearch, txStatus, txStatuses } = require('./search.js');
const { getLogger } = require('../../../../observability');
const logger = getLogger();

// Markers older hubs left open are settled one after another in a single pass.
const MAX_MARKERS_PER_PASS = 25;
const INPUTS_SPENT = 'INPUTS_MISSING_OR_SPENT';
// Refusals that say something about the node or its mempool now, not about the transaction.
const PASSING_REFUSALS = new Set(['SPEND_CONFLICT', 'REPLACEMENT_FEE', 'NODE_WARMING_UP', 'RATE_LIMITED',
    'MEMPOOL_FULL', 'MEMPOOL_MIN_FEE', 'MEMPOOL_CHAIN_TOO_LONG']);

const AFTER_A_DAY = 'or after 24 hours in which every completed lookup finds nothing';

// What the operator reads for each hold, and what ends it. `operator` marks a hold that
// may not end by itself, or whose cause would hold the next archive too.
const HOLDS = {
    no_identity: { text: 'no transaction was recorded for it and none was found; it ends when that head is mined, ' + AFTER_A_DAY },
    dropped_unproven: { text: 'chain and mempool do not have its transaction and its signed bytes were not saved; ' +
        'it ends when that is mined, ' + AFTER_A_DAY },
    search_failed: { operator: true, text: 'it could not be looked up, so this pass does not count towards the 24 hours' },
    maybe_in_mempool: { text: 'an unconfirmed transaction of the publisher address may be it; that is followed until it is mined or gone' },
    rebroadcast_refused: { operator: true, text: 'the node refused the same signed transaction; it is tried again on every pass' },
    rebroadcast_rejected: { operator: true, text: 'the node refused the same signed transaction for a reason that lasts, and ' +
        'chain and mempool do not have it; it is tried again on every pass and ends when it is mined, ' + AFTER_A_DAY },
    no_encoder: { operator: true, text: 'no DOGE encoder is configured to look its transaction up' },
    lookup_failed: { text: 'the DOGE indexer could not answer; it ends when the lookup works' },
    status_unreadable: { text: 'the DOGE encoder could not answer; it ends when the lookup works' },
    in_mempool: { text: 'its transaction is waiting in the DOGE mempool; it ends when that is mined, ' +
        'however long that takes (a fee too low for the miners can be why)' },
    awaiting_indexer: { text: 'its transaction is mined; it ends when the DOGE indexer has read that block' },
    rebroadcast: { text: 'its transaction had dropped out and the same signed bytes were sent again; it ends when that is mined' },
    paused: { text: 'publishing is paused, so its dropped transaction was not sent again' },
    inputs_unproven: { text: 'the node reports an input missing or spent, but not by a transaction proven confirmed; ' +
        'it is tried again on every pass and ends when that is settled, ' + AFTER_A_DAY },
    inputs_spent_shallow: { text: 'an input was spent by another confirmed transaction; it ends once that is buried' }
};

module.exports = {
    ...searchMethods,

    // Settle expired intents, newest first, until none is open. 'released' lets the caller
    // draw a new head, 'resumed' means the old round was finished, 'held' forbids a head.
    async resolveExpiredArchiveIntent(marker, signer){
        const network = String(marker.network);
        for(let pass = 0; pass < MAX_MARKERS_PER_PASS; pass++){
            const outcome = await this.resumeArchiveIntent(marker, signer);
            if(outcome !== 'released') return outcome;
            marker = await this.getLiveArchiveIntent(network);
            if(!marker) return 'released';
            if(this.archiveRoundIntentHeld(marker, network)) return 'held';
        }
        return 'held';
    },

    // The indexer shows no mined head under the marker's content key, or the marker has no
    // key to ask with (`readHead` absent). Decide from this address's own history and the
    // transaction itself. `lookOnly` never sends anything, so it leaves saved bytes alone.
    async resolveUnseenArchiveHead(marker, signer, { readHead, lookOnly, detail }){
        if(this.archiveRecordOutlived(marker)){
            await this.forgetArchiveRecord(marker);
            readHead = null;
        }
        if(!readHead){
            const history = await this.ownArchiveHeadOutcome(marker);
            if(history.kind === 'mined') return this.releaseArchiveIntent(marker, history.why);
        }
        const encoder = signer && signer.encoder;
        const { identity, unreadable } = this.archiveSendIdentityOf(marker);
        if(identity && identity.unsent)
            return this.releaseArchiveIntent(marker, 'the hub stopped before anything was sent');
        if(!identity || identity.txs.length === 0)
            return this.searchForUnsavedHead(marker, encoder, {
                txid: identity ? identity.txid : null, reason: identity ? 'dropped_unproven' : 'no_identity',
                readHead, detail: [detail, unreadable].filter(Boolean).join('; ') });
        if(lookOnly) return 'held';
        return this.resolveSavedArchiveHead(marker, encoder, identity, readHead);
    },

    // The transactions a marker names. Saved bytes that cannot be read back are no proof of
    // anything, so they count as not saved and only the returned txid is left to look for.
    archiveSendIdentityOf(marker){
        try { return { identity: readSendIdentity(marker) }; }
        catch(error){
            const unreadable = 'its saved transaction cannot be read (' + error.message + ')';
            logger.error('StateAnchorPublisher: archive batch ' + marker.batch_seq + ': ' + unreadable);
            return { identity: readSendIdentity({ txid: marker.txid }), unreadable };
        }
    },

    // The marker holds the signed transactions: chain and mempool are asked for exactly those.
    async resolveSavedArchiveHead(marker, encoder, identity, readHead){
        if(!encoder || typeof encoder.getTxStatus !== 'function')
            return this.holdArchiveIntent(marker, 'no_encoder', identity.txid);
        let status;
        try { status = await txStatus(encoder, identity.txid); }
        catch(error){ return this.holdArchiveIntent(marker, 'status_unreadable', identity.txid, error.message); }
        if(status === 'mempool') return this.holdSeenHead(marker, 'in_mempool', identity.txid);
        if(status === 'chain') return this.settleMinedHead(marker, encoder, identity.txid, readHead);
        return this.resendArchiveHead(marker, encoder, identity);
    },

    // The highest seq this address has mined settles a marker without a content key: the
    // same seq is that head, a higher one means a later round already took its place.
    async ownArchiveHeadOutcome(marker){
        const ix = this.indexers && this.indexers.DOGE;
        const outcome = await readArchiveSeqFloorOutcome({
            indexerCall: (coin, method, params) => this.indexerCall(coin, method, params),
            dogeAddress: this.dogeAddress, dogeIndexerUrl: ix && ix.url, logger
        });
        if(outcome.kind === 'none') return { kind: 'absent' };
        if(outcome.kind !== 'ok') return { kind: 'unknown' };
        const seq = Number(marker.batch_seq);
        if(outcome.seq < seq) return { kind: 'absent' };
        if(outcome.seq === seq) return { kind: 'mined', same: true, why: 'its head is mined' };
        return { kind: 'mined', same: false, why: 'this address already mined the later batch ' + outcome.seq };
    },

    // Send the same signed bytes again, funding transaction first. The money was committed
    // by the first send, so this can never pay for a second head.
    async resendArchiveHead(marker, encoder, identity){
        if(this.spendGuard && this.spendGuard.isPaused())
            return this.holdArchiveIntent(marker, 'paused', identity.txid);
        for(const tx of identity.txs){
            try {
                if(await txStatus(encoder, tx.txid) !== 'unknown') continue;
            } catch(error){ return this.holdArchiveIntent(marker, 'status_unreadable', tx.txid, error.message); }
            try { await encoder.broadcastTx(tx.hex); }
            catch(error){
                if(isAlreadyKnownTx(error)) continue;
                return this.judgeRefusedArchiveTx(marker, encoder, identity, tx, error);
            }
        }
        this.archiveHeadRebroadcasts++;
        return this.holdSeenHead(marker, 'rebroadcast', identity.txid);
    },

    // The node did not take `tx`. A refusal that lasts is a completed lookup that found
    // nothing, but only once both ids were asked for again after it: the transaction may
    // have reached the mempool or a block while it was being sent.
    async judgeRefusedArchiveTx(marker, encoder, identity, tx, error){
        const detail = error && error.message, rejected = isNodeRejectedTx(error);
        const reason = rejected && error.rpcData ? error.rpcData.node_reason : null;
        if(reason === INPUTS_SPENT) return this.judgeSpentArchiveInput(marker, encoder, identity, tx);
        let follow;
        try { follow = await this.parentStillGone(marker, encoder, tx); }
        catch(failure){ return this.holdArchiveIntent(marker, 'search_failed', tx.txid, failure.message); }
        if(!rejected || PASSING_REFUSALS.has(reason))
            return this.holdArchiveIntent(marker, 'rebroadcast_refused', tx.txid, detail);
        try {
            for(const txid of new Set([tx.txid, identity.txid]))
                if(await txStatus(encoder, txid) !== 'unknown') return this.holdSeenHead(marker, 'rebroadcast_refused', tx.txid, detail);
        } catch(failure){ return this.holdArchiveIntent(marker, 'status_unreadable', tx.txid, failure.message); }
        return this.countEmptyLookup(marker, { txid: identity.txid, reason: 'rebroadcast_rejected', detail, follow });
    },

    // A day that counted a missing parent starts over once every parent is known again,
    // whatever else the node has against `tx`. While one is gone, the search keeps saying so.
    async parentStillGone(marker, encoder, tx){
        if(!readSearch(marker).parentGone) return undefined;
        if((await txStatuses(encoder, tx.parents)).includes('unknown')) return { parentGone: true };
        await this.saveArchiveSearch(marker, 'found');
        return undefined;
    },

    // The node says an input of `tx` is missing or spent. A conflict that is only in the
    // mempool is reported differently, so with every parent confirmed the input was spent by
    // another confirmed transaction. The node gives the same answer once our own
    // transaction is mined and spent, so both ids are looked up again first. The finding
    // must then stand for the usual DOGE depth, since a reorg could undo that spend.
    // A parent that is neither on chain nor waiting proves nothing, but nothing can spend its
    // output either: with both ids unknown too, the pass is a lookup that found nothing.
    async judgeSpentArchiveInput(marker, encoder, identity, tx){
        const key = String(marker.network) + ':' + Number(marker.batch_seq);
        let parents, own;
        try {
            parents = await txStatuses(encoder, tx.parents);
            own = await txStatuses(encoder, new Set([tx.txid, identity.txid]));
        } catch(error){ return this.holdArchiveIntent(marker, 'status_unreadable', tx.txid, error.message); }
        const gone = parents.includes('unknown');
        // The reveal is sent only after its funding was seen or accepted in this same pass.
        const found = parents.includes('mempool') || own.some(status => status !== 'unknown') ||
            (gone && tx !== identity.txs[0]);
        if((found || gone) && this.archiveSpentInputSeen && this.archiveSpentInputSeen.key === key)
            this.archiveSpentInputSeen = null;
        if(found) return this.holdSeenHead(marker, 'inputs_unproven', tx.txid);
        if(gone) return this.countEmptyLookup(marker,
            { txid: identity.txid, reason: 'inputs_unproven', follow: { parentGone: true } });
        const tip = await this.readAnchorStampSweepTip();
        if(tip === null) return this.holdSeenHead(marker, 'lookup_failed', tx.txid);
        const seen = this.archiveSpentInputSeen;
        if(!seen || seen.key !== key || seen.txid !== tx.txid || tip < seen.tip)
            this.archiveSpentInputSeen = { key, txid: tx.txid, tip };
        if(tip - this.archiveSpentInputSeen.tip < this.dogeConfirmations)
            return this.holdSeenHead(marker, 'inputs_spent_shallow', tx.txid);
        return this.releaseArchiveIntent(marker, 'its transaction ' + tx.txid +
            ' can no longer confirm: an input was spent by another confirmed transaction');
    },

    // Count and log one held pass. getAnchorStats shows the reason and since when.
    holdArchiveIntent(marker, reason, txid, detail){
        const batchSeq = Number(marker.batch_seq);
        const same = this.archiveHold && this.archiveHold.batchSeq === batchSeq ? this.archiveHold : null;
        const rule = HOLDS[reason];
        this.archiveRoundsHeld++;
        this.archiveHold = { network: String(marker.network), batchSeq, reason, txid: txid || null,
                             needsOperator: rule.operator === true,
                             since: same ? same.since : Date.now(), passes: same ? same.passes + 1 : 1,
                             nothingFoundSince: readSearch(marker).since };
        const line = 'StateAnchorPublisher: ARCHIVE_HEAD_UNRESOLVED - archive batch ' + batchSeq + ' on ' +
            String(marker.network) + ' may already be paid for, so no new archive is published (' + reason + ', pass ' +
            this.archiveHold.passes + '): ' + rule.text + (txid ? '; txid ' + txid : '') + (detail ? '; ' + detail : '');
        if(rule.operator) logger.error(line); else logger.warn(line);
        return 'held';
    },

    // Close the marker and keep its row, so the durable seq floor still covers its seq.
    async releaseArchiveIntent(marker, why){
        await this.db.closeAnchorPublishedArchive(String(marker.network), Number(marker.batch_seq));
        this.archiveHold = null;
        this.archiveSpentInputSeen = null;
        logger.warn('StateAnchorPublisher: archive batch ' + marker.batch_seq + ' on ' + String(marker.network) +
                    ' no longer holds publishing: ' + why);
        return 'released';
    }
};
