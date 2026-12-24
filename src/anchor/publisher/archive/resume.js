/*********************************************************************
 * Copyright © 2025-2026 Dankest, LLC
 * SPDX-License-Identifier: AGPL-3.0-or-later
 * XChain Hub - durable archive restart recovery
 ********************************************************************/

'use strict';

const { getLogger } = require('../../../observability');
const logger = getLogger();

const ID_KEYS = [
    'matchIds', 'callIds', 'rewardIds', 'bridgeIds', 'policyIds',
    'listIds', 'checkpointIds', 'priceIds', 'tombstoneIds'
];

function whole(value){
    return Number.isSafeInteger(Number(value)) && Number(value) >= 0;
}

function checkpointShape(cp){
    if(!cp || !String(cp.chain || '') || !String(cp.network || '')) return false;
    return whole(cp.block_index) && whole(cp.checkpoint_seq) && whole(cp.snapshot_block);
}

module.exports = {

    // Save only the data needed after the signed head exists: its original lookup key,
    // continuation bytes, local row identities and reward outcome. The signed transaction
    // itself is saved apart, just before it is sent (send/signed_identity.js).
    archiveResumeRecord(round, onChainValid, attest){
        const cp = {
            chain: String(round.cp.chain), network: String(round.cp.network),
            block_index: Number(round.cp.block_index), checkpoint_seq: Number(round.cp.checkpoint_seq),
            snapshot_block: Number(round.cp.snapshot_block)
        };
        const ids = {};
        for(const key of ID_KEYS) ids[key] = Array.isArray(round[key]) ? round[key] : [];
        const publisher = this.identity ? this.identity.getPubkeyHex().toLowerCase() : null;
        return {
            v: 2, cp, batchSeq: Number(round.batchSeq), count: Number(round.count),
            crc: String(round.crc).toLowerCase(), chunks: round.chunks.slice(), ids,
            rowsFingerprint: round.rowsFingerprint || null,
            publisher,
            onChainValid: onChainValid === true,
            attested: !!(attest && attest.attested),
            attestSigs: (attest && Array.isArray(attest.sigs)) ? attest.sigs : []
        };
    },

    // Parse a local DB record defensively. A malformed saved identity holds rather than
    // letting a redraw spend against a round whose original head cannot be identified.
    archiveRoundFromResume(marker, signer){
        let saved = marker && marker.resume_json;
        if(!saved) return null;
        if(typeof saved === 'string') saved = JSON.parse(saved);
        if(!saved || ![1, 2].includes(Number(saved.v)) || !checkpointShape(saved.cp) ||
           !whole(saved.batchSeq) || Number(saved.batchSeq) !== Number(marker.batch_seq) ||
           !whole(saved.count) || !/^[0-9a-f]{8}$/i.test(String(saved.crc || '')) ||
           !Array.isArray(saved.chunks) || saved.chunks.length === 0 ||
           saved.chunks.some(chunk => typeof chunk !== 'string') ||
           !saved.ids || ID_KEYS.some(key => !Array.isArray(saved.ids[key])) ||
           typeof saved.onChainValid !== 'boolean' || !Array.isArray(saved.attestSigs) ||
           (Number(saved.v) >= 2 && !/^[0-9a-f]{64}$/i.test(String(saved.publisher || ''))))
            throw new Error('invalid saved archive resume record');
        return {
            saved,
            round: Object.assign({
                cp: saved.cp, batchSeq: Number(saved.batchSeq), count: Number(saved.count),
                crc: String(saved.crc).toLowerCase(), chunks: saved.chunks.slice(),
                rowsFingerprint: saved.rowsFingerprint || null,
                archivePublisher: saved.publisher || null, signer
            }, saved.ids)
        };
    },

    // Were this round's rows really archived by it? After the back-fill they carry its batch
    // number, unless every one of them was archived under another batch while this head was
    // unsettled. Then that batch earned the reward, and a second one must not be claimed.
    async archiveRowsMovedOn(round){
        if(!ID_KEYS.some(key => Array.isArray(round[key]) && round[key].length > 0)) return false;
        if(await this.db.hasRowsArchivedInBatch(round.batchSeq)) return false;
        logger.warn('StateAnchorPublisher: archive batch ' + round.batchSeq + ' is mined, but its rows were already ' +
                    'archived under another batch; it is closed without a reward or an announcement');
        return true;
    },

    async finishArchiveIntent(marker, round, txid, ids, outcome){
        const network = round.cp.network;
        const progress = marker || {};
        if(!progress.backfilled_at){
            await this.backfillBatch(round.batchSeq, ids.matchIds, txid, ids.callIds, ids.rewardIds,
                                     ids.bridgeIds, ids.policyIds, ids.checkpointIds,
                                     ids.priceIds, ids.tombstoneIds, ids.listIds);
            await this.markArchiveBackfilled(network, round.batchSeq);
            progress.backfilled_at = true;
        }
        // Peers may record a reward from the announcement too, so it is held back with it.
        const movedOn = marker ? await this.archiveRowsMovedOn(round) : false;
        if(!progress.finalized_at){
            if(!movedOn) this.announceArchiveFinalized(round, txid, ids);
            await this.markArchiveFinalized(network, round.batchSeq);
            progress.finalized_at = true;
        }
        if(!progress.rewarded_at){
            if(outcome.complete && !movedOn)
                await this.recordArchivePublish(round, txid, outcome.attested, outcome.attestSigs);
            await this.markArchiveRewarded(network, round.batchSeq);
            progress.rewarded_at = true;
        }
        await this.settleResumedArchiveIntent(network, round.batchSeq);
    },

    // Finish an expired intent before a new batch seq is drawn: 'resumed' when its mined
    // head was completed. With no mined head the send itself decides (send/resolve.js):
    // 'released' permits a fresh round, 'held' does not. `lookOnly` finishes and sends nothing.
    async resumeArchiveIntent(marker, signer, { lookOnly = false } = {}){
        let parsed;
        try { parsed = this.archiveRoundFromResume(marker, signer); }
        catch(error){
            const detail = 'its saved record cannot be read (' + error.message + ')';
            logger.error('StateAnchorPublisher: archive batch ' + marker.batch_seq + ': ' + detail);
            return this.resolveUnseenArchiveHead(marker, signer, { lookOnly, detail });
        }
        if(!parsed) return this.resolveUnseenArchiveHead(marker, signer, { lookOnly });
        const { saved, round } = parsed;
        const readHead = () => this.archiveAnchorLookup(round.cp, round, { resume: true });
        let head;
        try { head = await readHead(); }
        catch(error){
            return this.holdArchiveIntent(marker, 'lookup_failed', null, error.message);
        }
        if(!head) return this.resolveUnseenArchiveHead(marker, signer, { readHead, lookOnly });
        if(lookOnly) return 'held';
        return this.finishMinedArchive(marker, signer, saved, round, head);
    },

    // Publish what is missing of a mined head's chunks and complete its bookkeeping.
    async finishMinedArchive(marker, signer, saved, round, head){
        const txid = String(head.txid || '');
        this.noteOwnArchiveSeq(round.batchSeq);
        await this.markResumedArchiveSent(round.cp.network, round.batchSeq, txid);
        let lostChunks = 0;
        const onChainValid = saved.onChainValid === true && head.resume_invalid !== true;
        if(onChainValid){
            const chunkBroadcaster = signer && signer.broadcastFn
                ? signer.broadcastFn
                : (payload => this.defaultBroadcast(payload, signer, { allowUnconfirmed: true }));
            lostChunks = await this.broadcastArchiveChunks(
                round, round.batchSeq, chunkBroadcaster, round.cp, head.chunks_present);
        } else {
            logger.warn('StateAnchorPublisher: archive batch ' + round.batchSeq +
                        ' saved head is invalid; settling it as partial without publishing chunks');
        }

        const ids = this.archiveBackfillIds(round, lostChunks, onChainValid, !txid);
        const complete = lostChunks === 0 && onChainValid && !!txid;
        await this.finishArchiveIntent(marker, round, txid || null, ids, {
            complete, attested: saved.attested === true, attestSigs: saved.attestSigs || []
        });
        if(complete){
            if(round.rowsFingerprint){
                this['_lastPublishedArchiveFingerprint'] = round.rowsFingerprint;
                this['_lastPublishedArchiveBatchSeq'] = round.batchSeq;
            }
        }
        this.archiveHold = null;
        return 'resumed';
    }
};
