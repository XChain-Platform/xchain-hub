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

const crypto = require('crypto');
const constants = require('../../constants.js');
const { getLogger } = require('../../../../observability');
const logger = getLogger();

const ROW_KINDS = [
    'matches', 'calls', 'rewards', 'bridge_transfers', 'policy_snapshots',
    'state_checkpoints', 'price_snapshots', 'price_tombstones', 'list_snapshots',
    'capability_snapshots'
];
const ROOT = /^[0-9a-f]{64}$/;
const AUTHOR = /^[A-Za-z0-9]{1,64}$/;
const NETWORKS = new Set(['mainnet', 'testnet', 'regtest']);
const STATUSES = new Set(['proposed', 'signed', 'anchored', 'abandoned']);
const REQUEST_TTL_MS = 5 * 60 * 1000;
const REQUEST_CAP = 128;
const XANCROWS_REQ = constants.XANCROWS_REQ || 'XANCROWS_REQ';
const XANCROWS = constants.XANCROWS || 'XANCROWS';

function sha256(bytes) {
    return crypto.createHash('sha256').update(bytes).digest();
}

function leafHash(kind, rowJson) {
    const joined = Buffer.from(['XCAROW', '1', kind, rowJson].join('\0'), 'utf8');
    return sha256(Buffer.concat([Buffer.from([0]), joined]));
}

function nodeHash(left, right) {
    return sha256(Buffer.concat([Buffer.from([1]), left, right]));
}

function fixedRoot(leaves) {
    const empty = sha256(Buffer.concat([Buffer.from([2]), Buffer.from('XCHAIN_EMPTY_LEAF')]));
    let width = 1;
    while (width < leaves.length) width *= 2;
    let level = leaves.concat(Array.from({ length: width - leaves.length }, () => empty));
    while (level.length > 1) {
        const next = [];
        for (let i = 0; i < level.length; i += 2) next.push(nodeHash(level[i], level[i + 1]));
        level = next;
    }
    return level[0].toString('hex');
}

function value(row, names) {
    return names.map(name => row && row[name] != null ? String(row[name]) : '');
}

function rowKey(kind, row) {
    const keys = {
        matches: ['match_id'], calls: ['call_id', 'phase'],
        rewards: ['reward_type', 'round_number', 'validator_pubkey', 'round_qualifier'],
        bridge_transfers: ['transfer_id'], policy_snapshots: ['snapshot_id'],
        state_checkpoints: ['chain', 'network', 'block_index', 'checkpoint_seq'],
        price_snapshots: ['round_number', 'coin_pair'],
        price_tombstones: ['round_number', 'coin_pair'], list_snapshots: ['snapshot_id'],
        capability_snapshots: ['snapshot_block', 'capability', 'signing_pubkey', 'source']
    };
    const key = JSON.stringify(value(row, keys[kind]));
    if (key.length > 512) throw new Error('archive row key exceeds 512 characters');
    return key;
}

function archiveMaterial(bodyJson) {
    if (typeof bodyJson !== 'string') throw new Error('archive body must be its exact JSON string');
    let body;
    try { body = JSON.parse(bodyJson); } catch (_) { throw new Error('archive body is not valid JSON'); }
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('archive body must be an object');
    const rows = [];
    for (const kind of ROW_KINDS) {
        if (body[kind] === undefined) continue;
        if (!Array.isArray(body[kind])) throw new Error('archive body ' + kind + ' must be an array');
        for (const row of body[kind]) {
            if (!row || typeof row !== 'object' || Array.isArray(row))
                throw new Error('archive body ' + kind + ' contains a non-object row');
            const rowJson = JSON.stringify(row);
            rows.push({ kind, rowKey: rowKey(kind, row), rowJson, leafHash: leafHash(kind, rowJson) });
        }
    }
    if (rows.length === 0) throw new Error('archive root batch has no rows');
    return { body, rows, rowRoot: fixedRoot(rows.map(row => row.leafHash)) };
}

function normalizedArchive(details, status) {
    const network = String(details && details.network || '');
    const rowRoot = String(details && (details.rowRoot || details.row_root) || '');
    const author = String(details && details.author || '');
    const batchSeq = Number(details && (details.batchSeq != null ? details.batchSeq : details.batch_seq));
    const rowCount = Number(details && (details.rowCount != null ? details.rowCount : details.row_count));
    const matchCount = Number(details && (details.matchCount != null ? details.matchCount : details.match_count));
    if (!NETWORKS.has(network) || !ROOT.test(rowRoot) || !AUTHOR.test(author))
        throw new Error('archive root batch identity is invalid');
    if (!Number.isSafeInteger(batchSeq) || batchSeq < 0 || !Number.isSafeInteger(rowCount) || rowCount < 1 ||
        !Number.isSafeInteger(matchCount) || matchCount < 0 || matchCount > rowCount || !STATUSES.has(status))
        throw new Error('archive root batch counts or status are invalid');
    return { network, rowRoot, author, batchSeq, rowCount, matchCount, status,
        bodyJson: details.bodyJson != null ? details.bodyJson : details.body_json,
        anchorTxid: details.anchorTxid || details.anchor_txid || null,
        dogeBlock: details.dogeBlock != null ? details.dogeBlock : details.doge_block };
}

function checkedArchive(details, status) {
    const batch = normalizedArchive(details, status);
    const material = archiveMaterial(batch.bodyJson);
    if (material.rowRoot !== batch.rowRoot) throw new Error('archive body row root differs from announced root');
    if (material.rows.length !== batch.rowCount) throw new Error('archive body row count differs from announced count');
    if (!Array.isArray(material.body.matches) || material.body.matches.length !== batch.matchCount)
        throw new Error('archive body match count differs from announced count');
    if (String(material.body.network) !== batch.network)
        throw new Error('archive body network differs from announced batch');
    const rows = material.rows.map((row, leafIndex) => ({
        network: batch.network, rowRoot: batch.rowRoot, leafIndex,
        kind: row.kind, rowKey: row.rowKey, rowJson: row.rowJson,
        leafHash: row.leafHash.toString('hex')
    }));
    return { batch, rows };
}

function expectedAction(action) {
    return normalizedArchive({
        network: action && action.network,
        row_root: action && (action.row_root || action.ROW_ROOT),
        author: action && action.author,
        batch_seq: action && (action.batch_seq != null ? action.batch_seq : action.MATCH_BATCH_SEQ),
        row_count: action && (action.row_count != null ? action.row_count : action.ROW_COUNT),
        match_count: action && (action.match_count != null ? action.match_count : action.MATCH_COUNT),
        body_json: '{}',
        anchor_txid: action && (action.anchor_txid || action.txid),
        doge_block: action && (action.doge_block != null ? action.doge_block : action.block_index),
    }, 'anchored');
}

module.exports = {
    async storeRootArchive(details, status) {
        const checked = checkedArchive(details, status);
        await this.db.createAnchorRootBatch(checked.batch, checked.rows);
        return { rowRoot: checked.batch.rowRoot, rowCount: checked.rows.length };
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
        if (!(this.anchorRootRowRequests instanceof Map)) this.anchorRootRowRequests = new Map();
        const now = Date.now();
        for (const [key, entry] of this.anchorRootRowRequests)
            if (now - entry.requestedAt >= REQUEST_TTL_MS) this.anchorRootRowRequests.delete(key);
        while (this.anchorRootRowRequests.size >= REQUEST_CAP)
            this.anchorRootRowRequests.delete(this.anchorRootRowRequests.keys().next().value);
        const key = expected.network + '|' + expected.rowRoot;
        this.anchorRootRowRequests.set(key, { ...expected, requestedAt: now });
        if (!this.peerManager) return false;
        this.peerManager.broadcast(XANCROWS_REQ, { network: expected.network, row_root: expected.rowRoot });
        return true;
    },

    async handleRowsReq(envelope) {
        const data = envelope && envelope.data;
        const network = String(data && data.network || '');
        const rowRoot = String(data && data.row_root || '');
        if (!NETWORKS.has(network) || !ROOT.test(rowRoot) || !this.peerManager) return false;
        const found = await this.db.getAnchorRootBatch(network, rowRoot);
        if (!found || !found.length) return false;
        const row = found[0];
        return this.peerManager.sendToPeer(envelope.sender, XANCROWS, {
            network, row_root: rowRoot, author: row.author, batch_seq: Number(row.batch_seq),
            row_count: Number(row.row_count), match_count: Number(row.match_count), body_json: row.body_json
        });
    },

    async handleRows(envelope) {
        const data = envelope && envelope.data;
        const network = String(data && data.network || '');
        const rowRoot = String(data && data.row_root || '');
        const key = network + '|' + rowRoot;
        const pending = this.anchorRootRowRequests instanceof Map && this.anchorRootRowRequests.get(key);
        if (!pending || Date.now() - pending.requestedAt >= REQUEST_TTL_MS) return false;
        // Root is the content address. A peer may have stored the same rows under an
        // earlier author or sequence, so only root and signed counts select the body.
        if (Number(data.row_count) !== pending.rowCount || Number(data.match_count) !== pending.matchCount)
            return false;
        try {
            await this.storeAnchoredRootArchive({ ...pending, bodyJson: data.body_json });
            this.anchorRootRowRequests.delete(key);
            return true;
        } catch (error) {
            logger.warn('StateAnchorPublisher: refused XANCROWS for ' + network + '/' + rowRoot +
                ' because ' + (error && error.message ? error.message : 'validation failed'));
            return false;
        }
    },
};
