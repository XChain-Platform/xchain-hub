/*********************************************************************
 *
 * Copyright © 2025-2026 Dankest, LLC
 * Based on XChain Platform by Dankest, LLC - https://dankest.llc
 *
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * This file is part of XChain Platform. Licensed under the GNU Affero
 * General Public License v3.0 or later; see LICENSE.md. A commercial
 * license (without AGPL source-disclosure terms) is available -
 * contact legal@dankest.llc.
 *
 **********************************************************************
 *
 * XChain Hub - snapshot checkpoints for a hub that missed their broadcast.
 *
 * A finalized snapshot checkpoint reaches a hub outside the signer set only through
 * its round leader's one finalize broadcast. A hub that missed it asks a signer-set
 * peer here for the snapshot blocks it still lacks and verifies each answer exactly
 * as it verifies that broadcast, so this route serves stored rows and judges nothing.
 *
 ********************************************************************/

'use strict';

const nodeUtil = require('node:util');
const { HUB_SCHEMA_VERSION } = require('../../hub_schema_version');
const { snapshotCheckpointBlock } = require('../../consensus/snapshot_checkpoint/canonical.js');
const { snapshotGet } = require('./snapshot_concurrency_gate.js');

const ROUTE = '/hub-db/snapshot/snapshot_checkpoints';
// The most snapshot blocks one request may name; the requester asks for no more.
const MAX_SNAPSHOT_BLOCKS = 25;
const BLOCK = /^(?:0|[1-9]\d{0,15})$/;

// The distinct snapshot blocks of a comma-separated list, or null for anything else.
function parseSnapshotBlocks(value) {
    if (typeof value !== 'string' || value.length === 0) return null;
    const parts = value.split(',');
    if (parts.length > MAX_SNAPSHOT_BLOCKS) return null;
    const blocks = [];
    for (const part of parts) {
        if (!BLOCK.test(part)) return null;
        const block = Number(part);
        if (!Number.isSafeInteger(block)) return null;
        if (!blocks.includes(block)) blocks.push(block);
    }
    return blocks;
}

function parseSignatures(value) {
    try {
        const parsed = JSON.parse(value);
        return Array.isArray(parsed) ? parsed : null;
    } catch (e) {
        return null;
    }
}

// The finalize message shape the requester verifies: snapshot block, payload, signatures.
function finalizedEntry(snapshotBlock, row, signatures) {
    return {
        snapshot_block: snapshotBlock,
        cp: {
            chain: row.chain,
            network: row.network,
            block_index: Number(row.block_index),
            block_hash: row.block_hash,
            state_root: row.state_root,
            state_root_version: Number(row.state_root_version),
        },
        signatures,
    };
}

function mountSnapshotCheckpointFeed(app, { hub, HUB_NETWORK, logger }) {
    snapshotGet(app, ROUTE, async (req, res) => {
        const blocks = parseSnapshotBlocks(req.query.snapshot_blocks);
        if (blocks === null) return res.status(400).json({ error: 'BAD_PARAMS' });
        try {
            const network = (hub && hub.network) || HUB_NETWORK;
            const snapshotOf = new Map(blocks.map(block =>
                [snapshotCheckpointBlock(block, network), block]));
            const rows = await hub.db.listSnapshotCheckpointsAt('BTC', network, [...snapshotOf.keys()]);
            const checkpoints = [];
            for (const row of rows || []) {
                const snapshotBlock = snapshotOf.get(Number(row.block_index));
                const signatures = parseSignatures(row.validator_signatures);
                if (snapshotBlock === undefined || signatures === null) continue;
                checkpoints.push(finalizedEntry(snapshotBlock, row, signatures));
            }
            return res.status(200).json({
                table: 'snapshot_checkpoints', checkpoints, schema_version: HUB_SCHEMA_VERSION,
            });
        } catch (error) {
            if (logger && typeof logger.error === 'function')
                logger.error(nodeUtil.format('snapshot checkpoint feed error:', error));
            return res.status(503).json({ error: 'CHECKPOINTS_UNAVAILABLE' });
        }
    });
}

module.exports = { MAX_SNAPSHOT_BLOCKS, ROUTE, mountSnapshotCheckpointFeed, parseSnapshotBlocks };
