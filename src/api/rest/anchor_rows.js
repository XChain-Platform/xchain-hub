/*********************************************************************
 *
 * Copyright (c) 2025-2026 Dankest, LLC
 * Based on XChain Platform by Dankest, LLC - https://dankest.llc
 *
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * XChain Hub - public ANCHOR row-root body and proof routes.
 *
 ********************************************************************/

'use strict';

const nodeUtil = require('node:util');
const { canonicalMerkle } = require('../../anchor/publisher/archive/root/merkle_source.js');

const ROOT = /^[0-9a-f]{64}$/;
const UINT = /^(?:0|[1-9]\d*)$/;
const NETWORKS = new Set(['mainnet', 'testnet', 'regtest']);
const DEFAULT_LIMIT = 100;
const MAX_LIMIT = 1000;

function pathParams(req) {
    const network = String(req.params.network || '');
    const rowRoot = String(req.params.rowRoot || '');
    if (!NETWORKS.has(network) || !ROOT.test(rowRoot)) return null;
    return { network, rowRoot };
}

function pageParams(req) {
    const limitText = req.query.limit === undefined ? String(DEFAULT_LIMIT) : String(req.query.limit);
    const afterText = req.query.after === undefined ? '-1' : String(req.query.after);
    if (!UINT.test(limitText) || Number(limitText) < 1 || Number(limitText) > MAX_LIMIT) return null;
    if (afterText !== '-1' && !UINT.test(afterText)) return null;
    const after = Number(afterText);
    if (!Number.isSafeInteger(after)) return null;
    return { limit: Number(limitText), after };
}

function proofIndex(req, rowCount) {
    const text = String(req.params.leafIndex || '');
    if (!UINT.test(text)) return null;
    const index = Number(text);
    return Number.isSafeInteger(index) && index < rowCount ? index : null;
}

function oneBatch(rows) {
    return Array.isArray(rows) && rows.length ? rows[0] : null;
}

// Rebuilds the batch body from the stored rows in leaf order and proves one leaf with
// the canonical helpers. Every stored leaf hash must equal the canonical hash of its
// stored row, so a damaged row or leaf is an error and never a served proof.
function proofFromRows(rows, rowCount, leafIndex) {
    if (!Array.isArray(rows) || rows.length !== rowCount) throw new Error('stored row count mismatch');
    const merkle = canonicalMerkle();
    const body = {};
    rows.forEach((row, index) => {
        if (Number(row.leaf_index) !== index || !ROOT.test(String(row.leaf_hash)))
            throw new Error('stored leaf sequence is invalid');
        if (!merkle.ARCHIVE_ROW_KINDS.includes(row.kind)) throw new Error('stored row kind is invalid');
        if (!body[row.kind]) body[row.kind] = [];
        body[row.kind].push(JSON.parse(String(row.row_json)));
    });
    const leaves = merkle.archiveRowLeaves(body);
    if (leaves.length !== rowCount) throw new Error('stored leaf sequence is invalid');
    leaves.forEach((leaf, index) => {
        if (merkle.toHex(leaf) !== String(rows[index].leaf_hash)) throw new Error('stored leaf hash mismatch');
    });
    const root = merkle.toHex(merkle.fixedMerkleRoot(leaves));
    const { siblings } = merkle.fixedMerkleProof(leaves, leafIndex);
    const row = rows[leafIndex];
    if (!merkle.verifyArchiveRowProof(root, rowCount, row.kind, String(row.row_json), leafIndex, siblings))
        throw new Error('stored row does not verify against its proof');
    return { root, siblings };
}

function batchReply(batch) {
    return {
        network: batch.network, row_root: batch.row_root, author: batch.author,
        batch_seq: Number(batch.batch_seq), row_count: Number(batch.row_count),
        match_count: Number(batch.match_count), status: batch.status,
        anchor_txid: batch.anchor_txid || null,
        doge_block: batch.doge_block == null ? null : Number(batch.doge_block)
    };
}

function mountAnchorRowsRoutes(app, { hub, logger }) {
    app.get('/anchor/rows/:network/:rowRoot', async (req, res) => {
        const identity = pathParams(req);
        const page = pageParams(req);
        if (!identity || !page) return res.status(400).json({ error: 'BAD_PARAMS' });
        try {
            const batch = oneBatch(await hub.db.getAnchorRootBatch(identity.network, identity.rowRoot));
            if (!batch) return res.status(404).json({ error: 'ANCHOR_ROWS_NOT_FOUND' });
            const rows = await hub.db.findAnchorRootRows(identity.network, identity.rowRoot, page.after, page.limit);
            const last = rows.length ? Number(rows[rows.length - 1].leaf_index) : page.after;
            res.set('Cache-Control', batch.status === 'anchored' ? 'public, max-age=300, immutable' : 'public, max-age=30');
            return res.status(200).json({
                ...batchReply(batch), rows,
                next_after: rows.length === page.limit && last < Number(batch.row_count) - 1 ? last : null
            });
        } catch (error) {
            if (logger) logger.error(nodeUtil.format('anchor rows endpoint error:', error));
            return res.status(503).json({ error: 'ANCHOR_ROWS_UNAVAILABLE' });
        }
    });

    app.get('/anchor/rows/:network/:rowRoot/proof/:leafIndex', async (req, res) => {
        const identity = pathParams(req);
        if (!identity) return res.status(400).json({ error: 'BAD_PARAMS' });
        try {
            const batch = oneBatch(await hub.db.getAnchorRootBatch(identity.network, identity.rowRoot));
            if (!batch) return res.status(404).json({ error: 'ANCHOR_ROWS_NOT_FOUND' });
            const leafIndex = proofIndex(req, Number(batch.row_count));
            if (leafIndex === null) return res.status(400).json({ error: 'BAD_PARAMS' });
            const rows = await hub.db.findAnchorRootProofRows(identity.network, identity.rowRoot);
            const proof = proofFromRows(rows, Number(batch.row_count), leafIndex);
            if (proof.root !== identity.rowRoot) throw new Error('stored root differs from batch root');
            res.set('Cache-Control', batch.status === 'anchored' ? 'public, max-age=300, immutable' : 'public, max-age=30');
            return res.status(200).json({
                ...batchReply(batch), leaf_index: leafIndex, kind: rows[leafIndex].kind,
                row_key: rows[leafIndex].row_key, row_json: rows[leafIndex].row_json,
                leaf_hash: rows[leafIndex].leaf_hash, siblings: proof.siblings
            });
        } catch (error) {
            if (logger) logger.error(nodeUtil.format('anchor row proof endpoint error:', error));
            return res.status(503).json({ error: 'ANCHOR_ROWS_UNAVAILABLE' });
        }
    });
}

module.exports = { MAX_LIMIT, mountAnchorRowsRoutes, proofFromRows };
