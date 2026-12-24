/*********************************************************************
 *
 * Copyright (c) 2025-2026 Dankest, LLC
 * Based on XChain Platform by Dankest, LLC - https://dankest.llc
 *
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * This file is part of XChain Platform. Licensed under the GNU Affero
 * General Public License v3.0 or later; see LICENSE.md.
 *
 * ANCHOR publisher - durable row-root body store and peer fetch.
 *
 ********************************************************************/

'use strict';

const { XANCROWS } = require('../../constants.js');
const {
    NETWORKS, ROOT, servedRootBody, normalizedArchive, checkedArchive, storeChecked,
    settleRootBody, expectedAction
} = require('./root_store_archive.js');
const {
    rootPageBytes, rootEnvelopeMaxBytes, payloadMargin, requestKey,
    queueRequest
} = require('./root_store_transport.js');
const { handleRows: receiveRows } = require('./root_store_receive.js');

module.exports = {
    async storeRootArchive(details, status) {
        return storeChecked(this, checkedArchive(details, status));
    },

    storeProposedRootArchive(details) {
        return this.storeRootArchive(details, 'proposed');
    },

    storeSignedRootArchive(details) {
        return this.storeRootArchive(details, 'signed');
    },

    storeAnchoredRootArchive(details) {
        return this.storeRootArchive(details, 'anchored');
    },

    requestRootArchiveRows(action) {
        const expected = expectedAction(action);
        return queueRequest(this, expected, { purpose: 'settle' });
    },

    rootArchiveRowsRequestPending(action) {
        if (!(this.anchorRootRowRequests instanceof Map)) return false;
        const expected = expectedAction(action);
        const pending = this.anchorRootRowRequests.get(requestKey(expected, 'settle'));
        return Boolean(pending && (pending.retryTimer || pending.testHarnessUnbound));
    },

    requestRootArchiveSignBody(action) {
        const expected = normalizedArchive({
            network: action.network, rowRoot: action.rowRoot, author: action.author,
            batchSeq: action.batchSeq, rowCount: action.rowCount,
            matchCount: action.matchCount, bodyJson: '{}'
        }, 'signed');
        return queueRequest(this, expected, { purpose: 'sign', signContext: action.signContext });
    },

    async handleRowsReq(envelope) {
        const data = envelope && envelope.data;
        const network = String(data && data.network || '');
        const rowRoot = String(data && data.row_root || '');
        if (!NETWORKS.has(network) || !ROOT.test(rowRoot) || !this.peerManager) return false;
        // v1.0.10 asks without a cursor and only understands body_json. Retain that
        // reply for small bodies, but never emit it when the complete envelope could
        // approach the socket ceiling. Oversized bodies wait for the peer to upgrade.
        if(data.cursor == null){
            const found = await this.db.getAnchorRootBatch(network, rowRoot);
            if (!found || !found.length) return false;
            const row = found[0];
            const legacy = {
                network, row_root: rowRoot, author: row.author, batch_seq: Number(row.batch_seq),
                row_count: Number(row.row_count), match_count: Number(row.match_count),
                body_json: String(row.body_json)
            };
            if(Buffer.byteLength(JSON.stringify(legacy), 'utf8') + payloadMargin(this) >
               rootEnvelopeMaxBytes(this))
                return false;
            return this.peerManager.sendToPeer(envelope.sender, XANCROWS, legacy);
        }
        const served = await servedRootBody(this, network, rowRoot);
        if (!served) return false;
        const { row, body } = served;
        const cursor = data && data.cursor == null ? 0 : Number(data.cursor);
        if (!Number.isSafeInteger(cursor) || cursor < 0 || cursor > body.length) return false;
        const chunk = body.subarray(cursor, cursor + rootPageBytes(this));
        const nextCursor = cursor + chunk.length;
        return this.peerManager.sendToPeer(envelope.sender, XANCROWS, {
            network, row_root: rowRoot, author: row.author, batch_seq: Number(row.batch_seq),
            row_count: Number(row.row_count), match_count: Number(row.match_count),
            cursor, next_cursor: nextCursor, done: nextCursor === body.length,
            body_b64: chunk.toString('base64url')
        });
    },

    async settleRootArchiveBody(expected, bodyJson) {
        return settleRootBody(this, expected, bodyJson);
    },

    async handleRows(envelope) {
        return receiveRows(this, envelope);
    },

    rootRowsPageBytes(){
        return rootPageBytes(this);
    },

    rootRowsEnvelopeMaxBytes(){ return rootEnvelopeMaxBytes(this); }
};
