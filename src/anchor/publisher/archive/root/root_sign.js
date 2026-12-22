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

async function verifiedRootBody(publisher, data, mine, expected){
    const decoded = decodeRootBody(data.archive_b64);
    if(!decoded) return null;
    let commitment;
    try { commitment = archiveRootCommitment(decoded.body); }
    catch(_error){ return null; }
    if(commitment.rowCount !== expected.rowCount ||
       commitment.matchCount !== expected.matchCount ||
       commitment.rowRoot !== expected.rowRoot) return null;
    const verdict = await publisher.verifyArchiveRows(decoded.body,
        Number(mine.snapshot_block), mine.network);
    if(verdict && verdict.ok === true) return decoded;
    // A deterministic per-row failure is answered with a signed refusal naming the rows,
    // so the leader can quarantine them instead of retrying the same batch.
    if(verdict && Array.isArray(verdict.refused) && verdict.refused.length)
        publisher.broadcastRootRowRefusal(expected.batchSeq, verdict.refused, expected.rowRoot);
    return null;
}

module.exports = {
    // A refusal of a root-form round names its row root and rides the root reply type.
    broadcastRootRowRefusal(batchSeq, refused, rowRoot){
        if(!this.peerManager || !this.identity) return;
        const rows = this.normalizedRefusedRows(refused);
        if(rows.length === 0) return;
        this.peerManager.broadcast(XANCROOT_SIGN, {
            batch_seq: Number(batchSeq), row_root: String(rowRoot),
            sig_pubkey: this.identity.getPubkeyHex().toLowerCase(), sig: '',
            refused_rows: rows,
            refusal_sig: this.identity.sign(this.archiveRowRefusalCanonical(Number(batchSeq), rows, rowRoot))
        });
    },

    // A signed row refusal made the root round unreachable: settle its pending result so
    // the bundle carries on without the archive, and retry the batch without the row.
    endRefusedRootRound(round){
        this._leaderRetryDue = true;
        this.finishFoldArchiveRound(round, null);
    },

    async handleRootSignReq(envelope){
        const d = envelope && envelope.data;
        if(!this.identity || !d || !d.checkpoint) return;
        const cp = d.checkpoint;
        if(!(await publisherRowRootGateReady(this, cp))) return;
        const sender = String(d.sig_pubkey || '').toLowerCase();
        const myPubkey = this.identity.getPubkeyHex().toLowerCase();
        if(!sender || sender === myPubkey) return;
        const fields = rootRequestFields(d);
        if(!fields) return;
        const { batchSeq, rowCount, matchCount, rowRoot } = fields;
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
        const myNextSeq = await this.getNextBatchSeq();
        if(batchSeq < Number(myNextSeq)) return;
        // The signed identity is recorded before this hub's own signer and body checks, so a
        // hub that cannot co-sign still recognizes the leader's later announcement.
        this.recordObservedArchiveLeader(batchSeq, sender, cp);
        this.recordObservedRootArchiveKey(batchSeq, sender, {
            cp, rowRoot, rowCount, matchCount
        });
        if(!signingPubkeys.includes(myPubkey)) return;
        const decoded = await verifiedRootBody(this, d, mine, fields);
        if(!decoded) return;
        this.recordObservedArchiveContent(batchSeq, sender, decoded.body);
        if(!(await this.claimArchiveWrapperSlot(canonical))) return;
        await this.storeSignedRootArchive({
            network: String(cp.network), author: sender,
            cp, batchSeq, rowRoot, rowCount, matchCount,
            bodyJson: decoded.json
        });
        this.peerManager.broadcast(XANCROOT_SIGN, {
            network: String(d.network), snapshot_block: Number(d.snapshot_block),
            batch_seq: batchSeq, row_root: rowRoot,
            sig_pubkey: myPubkey, sig: this.identity.sign(canonical)
        });
    },

    async handleRootSign(envelope){
        const d = envelope && envelope.data;
        const round = this._foldArchiveRound;
        if(!round || round.done || Number(round.form) !== 2 || !d) return;
        if(Number(d.batch_seq) !== round.batchSeq ||
           String(d.row_root || '').toLowerCase() !== round.rowRoot) return;
        const pubkey = String(d.sig_pubkey || '').toLowerCase();
        if(!round.validators.some(member => member.pubkey === pubkey)) return;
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
