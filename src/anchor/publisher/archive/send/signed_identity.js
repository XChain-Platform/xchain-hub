/*********************************************************************
 * Copyright © 2025-2026 Dankest, LLC
 * SPDX-License-Identifier: AGPL-3.0-or-later
 * XChain Hub - the signed transactions behind one archive head
 *
 * An archive head may go out as one transaction or as a funding transaction and
 * the reveal that spends it. Their signed bytes are saved on the durable intent
 * before the first one is broadcast, so a restart can ask chain and mempool for
 * the exact transaction and send the same bytes again instead of paying twice.
 ********************************************************************/

'use strict';

const crypto = require('crypto');
const { markNeverSent, revealFields } = require('../../../../lib/guards/idempotent_broadcast.js');
const { getLogger } = require('../../../../observability');
const logger = getLogger();

const TXID_RE = /^[0-9a-f]{64}$/;
const IDENTITY_VERSION = 1;

function sha256(bytes){ return crypto.createHash('sha256').update(bytes).digest(); }

function reversedHex(bytes){ return Buffer.from(bytes).reverse().toString('hex'); }

// Read a bitcoin-style variable length integer; returns [value, next offset].
function readVarInt(buf, at){
    const first = buf.readUInt8(at);
    if(first < 0xfd) return [first, at + 1];
    if(first === 0xfd) return [buf.readUInt16LE(at + 1), at + 3];
    if(first === 0xfe) return [buf.readUInt32LE(at + 1), at + 5];
    return [Number(buf.readBigUInt64LE(at + 1)), at + 9];
}

// The txid and the distinct parent txids of one signed Dogecoin transaction. Dogecoin
// has no witness form, so the txid is the double SHA-256 of the bytes as sent.
function readSignedTx(hex){
    if(typeof hex !== 'string' || hex.length < 20 || hex.length % 2 !== 0 || !/^[0-9a-f]+$/i.test(hex))
        throw new Error('signed archive transaction is not hex');
    const buf = Buffer.from(hex, 'hex');
    let [count, at] = readVarInt(buf, 4);
    if(count < 1) throw new Error('signed archive transaction has no inputs');
    const parents = new Set();
    for(let i = 0; i < count; i++){
        if(at + 36 > buf.length) throw new Error('signed archive transaction is cut short');
        parents.add(reversedHex(buf.subarray(at, at + 32)));
        const [scriptLength, scriptAt] = readVarInt(buf, at + 36);
        at = scriptAt + scriptLength + 4;
    }
    if(at >= buf.length) throw new Error('signed archive transaction is cut short');
    return { txid: reversedHex(sha256(sha256(buf))), parents: Array.from(parents), hex: hex.toLowerCase() };
}

// The stored form: signed bytes in send order, the head (the one indexers decode) last.
function sendIdentity(txHexes){
    if(!Array.isArray(txHexes) || txHexes.length < 1 || txHexes.length > 2)
        throw new Error('an archive head is one or two signed transactions');
    const txs = txHexes.map(readSignedTx);
    if(txs.length === 2 && !txs[1].parents.includes(txs[0].txid))
        throw new Error('the archive reveal does not spend its funding transaction');
    return { v: IDENTITY_VERSION, head: txs[txs.length - 1].txid, txs: txs.map(tx => tx.hex) };
}

// What a new intent starts with. A sender that always saves before it sends leaves this
// value in place only while nothing has been sent, so a hub killed in between can tell.
// Null when the sender gives no such promise: an empty marker then proves nothing.
function unsentIdentityJson(signer){
    if(!signer) return null;
    const saves = signer.broadcastFn ? signer.broadcastFn.callsBeforeBroadcast === true : true;
    return saves ? JSON.stringify({ v: IDENTITY_VERSION, unsent: true }) : null;
}

function isUnsent(marker){
    if(!marker || !marker.send_json || marker.txid || marker.sent_at) return false;
    const saved = typeof marker.send_json === 'string' ? JSON.parse(marker.send_json) : marker.send_json;
    return !!saved && Number(saved.v) === IDENTITY_VERSION && saved.unsent === true && saved.txs === undefined;
}

// The head txid and signed transactions a marker names. A marker with only a returned
// txid can be looked up but not sent again; null means nothing identifies the send, and
// { unsent: true } that nothing left the hub.
// Throws on a stored identity that does not reproduce itself.
function readSendIdentity(marker){
    if(isUnsent(marker)) return { unsent: true };
    let saved = marker && marker.send_json;
    if(typeof saved === 'string') saved = JSON.parse(saved);
    if(saved && saved.unsent !== true){
        const rebuilt = sendIdentity(saved && saved.txs);
        if(Number(saved.v) !== IDENTITY_VERSION || rebuilt.head !== saved.head)
            throw new Error('saved archive send identity does not match its transactions');
        return { txid: rebuilt.head, txs: rebuilt.txs.map(readSignedTx) };
    }
    const txid = String((marker && marker.txid) || '').toLowerCase();
    return TXID_RE.test(txid) ? { txid, txs: [] } : null;
}

const signedIdentityMethods = {

    // Save the signed bytes on the open intent. Throws when they cannot be saved, and the
    // caller must then not broadcast: an unrecorded send cannot be recognised later.
    async recordArchiveSendIdentity(network, batchSeq, txHexes){
        const identity = sendIdentity(txHexes);
        const result = await this.db.updateAnchorPublishedArchiveSend(
            JSON.stringify(identity), String(network), Number(batchSeq));
        if(result && result.affectedRows !== undefined && Number(result.affectedRows) < 1)
            throw new Error('archive batch ' + batchSeq + ' has no open intent to record its transaction on');
        return identity;
    },

    // The broadcaster for one archive head. Both pipelines call beforeBroadcast with the
    // signed transactions, in send order, before the first leaves the hub. A signer module
    // that ignores the option still works, but a send it loses has no identity.
    archiveHeadBroadcaster(signer, network, batchSeq){
        const beforeBroadcast = async txHexes => {
            try { return await this.recordArchiveSendIdentity(network, batchSeq, txHexes); }
            catch(e){ throw markNeverSent(e); }
        };
        return signer && signer.broadcastFn
            ? payload => signer.broadcastFn(payload, { beforeBroadcast })
            : payload => this.defaultBroadcast(payload, signer, { beforeBroadcast });
    },

    // Keep what a signer module reported about a send that may have landed. The reveal
    // bytes name the head even when the module never called beforeBroadcast, and any such
    // report disproves an intent that still reads as unsent.
    async keepArchiveSendEvidence(network, batchSeq, error){
        const reveal = revealFields(error);
        if(Object.keys(reveal).length === 0) return;
        try {
            const rows = await this.db.getAnchorPublishedArchive(String(network));
            const open = (rows || []).find(row => Number(row.batch_seq) === Number(batchSeq));
            if(open && open.send_json && !isUnsent(open)) return;
            if(isUnsent(open)) await this.db.updateAnchorPublishedArchiveSend(null, String(network), Number(batchSeq));
            if(reveal.revealTxHex) await this.recordArchiveSendIdentity(network, batchSeq, [reveal.revealTxHex]);
        } catch(e){
            logger.warn('StateAnchorPublisher: could not save the reveal of archive batch ' + batchSeq +
                        ' on its intent; the anchor dead-letter file still has it: ' + (e && e.message));
        }
    }
};

module.exports = { signedIdentityMethods, unsentIdentityJson, readSendIdentity, readSignedTx, sendIdentity };
