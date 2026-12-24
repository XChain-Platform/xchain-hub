/*********************************************************************
 *
 * Copyright © 2025-2026 Dankest, LLC
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * XChain Hub - row-root archive follower signing
 *
 ********************************************************************/

'use strict';

const zlib = require('zlib');
const canonicalForms = require('../../canonical_forms.js');
const ValidatorIdentity = require('../../../../validators/identity.js');
const { resolveQuorumNetwork } = require('../../../quorum_network.js');
const { archiveRootCommitment, publisherRowRootGateReady } = require('./row_root.js');
const { XANCROOT_SIGN, ARCHIVE_MAX_JSON_BYTES } = require('../../constants.js');

// The leader's body is at most ARCHIVE_MAX_JSON_BYTES of UTF-8 (root_round.js sizedRootArchive),
// gzipped as is (selection.js archiveWire). The decoded string is measured again because
// invalid UTF-8 grows when it is replaced, and the store refuses anything past the cap.
function decodeRootBody(encoded){
    let json;
    try {
        json = zlib.gunzipSync(Buffer.from(String(encoded || ''), 'base64url'), {
            maxOutputLength: ARCHIVE_MAX_JSON_BYTES
        }).toString('utf8');
    } catch(_error){ return null; }
    if(Buffer.byteLength(json, 'utf8') > ARCHIVE_MAX_JSON_BYTES) return null;
    try { return { json, body: JSON.parse(json) }; }
    catch(_error){ return null; }
}

function rootRequestFields(data){
    const fields = {
        batchSeq: Number(data.batch_seq),
        rowCount: Number(data.row_count),
        matchCount: Number(data.match_count),
        rowRoot: String(data.row_root || '').toLowerCase()
    };
    if(!Number.isSafeInteger(fields.batchSeq) || !Number.isSafeInteger(fields.rowCount) ||
       !Number.isSafeInteger(fields.matchCount) || !/^[0-9a-f]{64}$/.test(fields.rowRoot)){
        return null;
    }
    return fields;
}

// The wrapper canonical over this hub's own checkpoint row, roots included, as the fold
// follower signs it: the wire checkpoint carries no roots, and the roots signed are ours.
// Null for a row the root canonical refuses, such as one carrying supersession fields.
function ownRootCanonical(row, fields){
    try {
        return canonicalForms.rootArchiveCanonical(row, fields.batchSeq,
            fields.rowCount, fields.matchCount, fields.rowRoot);
    } catch(_error){ return null; }
}

function proposalMatches(batch, rowRoot){
    return batch && String(batch.status) === 'signed' &&
        String(batch.row_root || '').toLowerCase() === String(rowRoot || '').toLowerCase();
}

function sameCheckpointSlot(batch, checkpoint){
    return batch && checkpoint &&
        String(batch.chain) === String(checkpoint.chain) &&
        String(batch.network) === String(checkpoint.network) &&
        Number(batch.block_index) === Number(checkpoint.block_index) &&
        Number(batch.checkpoint_seq) === Number(checkpoint.checkpoint_seq);
}

async function durableRootsAtSeq(ctx, network, batchSeq){
    if(!ctx.db || typeof ctx.db.findAnchorRootBatchesBySeq !== 'function') return [];
    return await ctx.db.findAnchorRootBatchesBySeq(String(network), Number(batchSeq)) || [];
}

async function verifiedRootBody(publisher, data, mine, expected){
    const decoded = decodeRootBody(data.archive_b64);
    if(!decoded) return null;
    return verifiedRootBodyJson(publisher, decoded.json, mine, expected);
}

async function verifiedRootBodyJson(publisher, json, mine, expected){
    if(typeof json !== 'string' || Buffer.byteLength(json, 'utf8') > ARCHIVE_MAX_JSON_BYTES) return null;
    let body;
    try { body = JSON.parse(json); }
    catch(_error){ return null; }
    let commitment;
    try { commitment = archiveRootCommitment(body); }
    catch(_error){ return null; }
    if(commitment.rowCount !== expected.rowCount ||
       commitment.matchCount !== expected.matchCount ||
       commitment.rowRoot !== expected.rowRoot) return null;
    const verdict = await publisher.verifyArchiveRows(body,
        Number(mine.snapshot_block), mine.network);
    if(verdict && verdict.ok === true) return { json, body };
    // A deterministic per-row failure is answered with a signed refusal naming the rows,
    // so the leader can quarantine them instead of retrying the same batch.
    if(verdict && Array.isArray(verdict.refused) && verdict.refused.length)
        publisher.broadcastRootRowRefusal(expected.batchSeq, verdict.refused, expected.rowRoot);
    return null;
}

async function finishRootSignRequest(ctx, d, fields, details){
    const { batchSeq, rowCount, matchCount, rowRoot } = fields;
    const { cp, sender, mine, canonical, myPubkey } = details;
    const signContext = { cp, sender, mine, canonical, myPubkey,
        network: String(d.network), snapshotBlock: Number(d.snapshot_block) };
    // Old leaders may still inline the compressed body. New leaders send only
    // the commitment and serve the exact body through bounded XANCROWS pages.
    if(d.archive_b64){
        const decoded = await verifiedRootBody(ctx, d, mine, fields);
        if(!decoded) return;
        return ctx.finishFetchedRootSign({
            network: String(cp.network), batchSeq, rowRoot, rowCount, matchCount,
            signContext
        }, decoded);
    }
    ctx.requestRootArchiveSignBody({
        network: String(cp.network), rowRoot, author: sender,
        batchSeq, rowCount, matchCount, signContext
    });
}

module.exports = {
    // A refusal of a root-form round names its row root and rides the root reply type.
    broadcastRootRowRefusal(batchSeq, refused, rowRoot){
        const rows = this.normalizedRefusedRows(refused);
        if(rows.length === 0) return;
        this.broadcastPagedArchiveRowRefusal(XANCROOT_SIGN, batchSeq, rows, rowRoot);
    },

    // A signed row refusal made the root round unreachable: settle its pending result so
    // the bundle carries on without the archive, and retry the batch without the row.
    async endRefusedRootRound(round){
        const network = String(round && (round.bundleNetwork || (round.cp && round.cp.network)) || '');
        const rowRoot = String(round && round.rowRoot || '').toLowerCase();
        if(this.db && typeof this.db.updateAnchorRootBatchAbandoned === 'function' && network && rowRoot)
            await this.db.updateAnchorRootBatchAbandoned(network, rowRoot);
        this._leaderRetryDue = true;
        this.finishFoldArchiveRound(round, null);
    },

    async handleRootSignReq(envelope){
        const d = envelope && envelope.data;
        if(!this.identity || !d || !d.checkpoint) return;
        const cp = d.checkpoint;
        const sender = String(d.sig_pubkey || '').toLowerCase();
        const myPubkey = this.identity.getPubkeyHex().toLowerCase();
        if(!sender || sender === myPubkey) return;
        const fields = rootRequestFields(d);
        if(!fields) return;
        const { batchSeq, rowCount, matchCount, rowRoot } = fields;
        // A future sequence is the common cheap rejection. A stale sequence with no
        // durable signature is cheap too; a signed one reaches authentication so this
        // signer can report the root that owns the slot.
        const myNextSeq = await this.getNextBatchSeq();
        if(batchSeq > Number(myNextSeq)) return;
        let durable = null;
        if(batchSeq < Number(myNextSeq)){
            durable = await durableRootsAtSeq(this, String(cp.network), batchSeq);
            if(!durable.some(batch => String(batch.status) === 'signed')) return;
        }
        if(!(await publisherRowRootGateReady(this, cp))) return;
        // Match our own checkpoint row first, so the signer set is only ever read at a
        // snapshot_block this hub already holds, never at a height the peer picks.
        const local = await this.db.getStateCheckpointByChainAndNetwork(
            cp.chain, cp.network, Number(cp.block_index));
        const mine = this.ownArchiveWrapper(local, cp);
        if(!mine) return;
        const canonical = ownRootCanonical(local[0], fields);
        if(!canonical || !ValidatorIdentity.verify(canonical, String(d.sig || ''), sender)) return;
        const signingPubkeys = await this.archiveFollowerPubkeys(
            Number(mine.snapshot_block), resolveQuorumNetwork(cp, this.network), 'archive_publish');
        if(!signingPubkeys.includes(sender)) return;
        if(durable === null)
            durable = await durableRootsAtSeq(this, String(cp.network), batchSeq);
        if(durable.some(batch => String(batch.status) === 'anchored')) return;
        const signed = durable.filter(batch =>
            String(batch.status) === 'signed' && sameCheckpointSlot(batch, cp));
        const identicalReplay = signed.some(batch => proposalMatches(batch, rowRoot));
        if((signed.length > 0 && !identicalReplay) ||
           (batchSeq < Number(myNextSeq) && !identicalReplay)){
            return;
        }
        if(typeof this.reconcileRootBatchSeq === 'function' &&
           await this.reconcileRootBatchSeq(String(cp.network), batchSeq)) return;
        // The signed identity is recorded before this hub's own signer and body checks, so a
        // hub that cannot co-sign still recognizes the leader's later announcement.
        this.recordObservedArchiveLeader(batchSeq, sender, cp);
        this.recordObservedRootArchiveKey(batchSeq, sender, {
            cp, rowRoot, rowCount, matchCount
        });
        if(!signingPubkeys.includes(myPubkey)) return;
        return finishRootSignRequest(this, d, fields,
            { cp, sender, mine, canonical, myPubkey });
    },

    async acceptFetchedRootSignBody(pending, bodyJson){
        const context = pending && pending.signContext;
        if(!context) return false;
        const decoded = await verifiedRootBodyJson(this, bodyJson, context.mine, {
            batchSeq: pending.batchSeq, rowCount: pending.rowCount,
            matchCount: pending.matchCount, rowRoot: pending.rowRoot
        });
        if(!decoded) return false;
        await this.finishFetchedRootSign(pending, decoded);
        return true;
    },

    async finishFetchedRootSign(pending, decoded){
        const context = pending.signContext;
        this.recordObservedArchiveContent(pending.batchSeq, context.sender, decoded.body);
        if(!(await this.claimArchiveWrapperSlot(context.canonical))) return false;
        await this.storeSignedRootArchive({
            network: pending.network, author: context.sender, cp: context.cp,
            batchSeq: pending.batchSeq, rowRoot: pending.rowRoot,
            rowCount: pending.rowCount, matchCount: pending.matchCount,
            bodyJson: decoded.json
        });
        this.peerManager.broadcast(XANCROOT_SIGN, {
            network: context.network, snapshot_block: context.snapshotBlock,
            batch_seq: pending.batchSeq, row_root: pending.rowRoot,
            sig_pubkey: context.myPubkey, sig: this.identity.sign(context.canonical)
        });
        return true;
    },

    async handleRootSign(envelope){
        const d = envelope && envelope.data;
        const round = this._foldArchiveRound;
        if(!round || round.done || Number(round.form) !== 2 || !d) return;
        if(Number(d.batch_seq) !== round.batchSeq ||
           String(d.row_root || '').toLowerCase() !== round.rowRoot) return;
        const pubkey = String(d.sig_pubkey || '').toLowerCase();
        if(!round.validators.some(member => member.pubkey === pubkey)) return;
        if(d.signed_root) return;
        if(Array.isArray(d.refused_rows)){
            const rows = this.normalizedRefusedRows(d.refused_rows);
            if(rows.length === 0) return;
            if(!ValidatorIdentity.verify(
                this.archiveRowRefusalCanonical(round.batchSeq, rows, round.rowRoot),
                String(d.refusal_sig || ''), pubkey)) return;
            await this.recordArchiveRowRefusal(round, pubkey, rows);
            return;
        }
        if(!ValidatorIdentity.verify(round.canonical, String(d.sig || ''), pubkey)) return;
        round.signatures.set(pubkey, String(d.sig));
        this.checkRootArchiveQuorum(round);
    }
};
