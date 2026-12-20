/*********************************************************************
 *
 * Copyright © 2025–2026 Dankest, LLC
 * Based on XChain Platform by Dankest, LLC – https://dankest.llc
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
 * XChain Hub - hub DB sync channel, the form-2 archive root snapshot pages.
 *
 * GET /hub-db/snapshot/anchor_root_batches and /hub-db/snapshot/anchor_root_rows
 * bootstrap a mirror's copy of the anchored row store, id-paged like every other
 * mirrored table. Only anchored batches and the leaves of anchored batches are
 * served: proposed, signed and abandoned bodies are hub-local coordination state.
 * Mounted inside mountSnapshotRoutes, behind its auth, concurrency and query gates.
 * They are optional mirror tables: only a consumer that names them on its subscribe
 * URL drains them (src/peers/hub_db/optional_tables.js), so they need no schema bump.
 *
 ********************************************************************/

'use strict';

const nodeUtil = require('node:util');
const { HUB_SCHEMA_VERSION } = require('../../hub_schema_version');
const { ARCHIVE_MAX_JSON_BYTES } = require('../../anchor/publisher/constants');
const { snapshotGet } = require('./snapshot_concurrency_gate');

// A batch row carries its whole archive body. Mirrors ask for ten rows and read a
// shorter page as drained, so the byte budget admits ten bodies at the builder's cap
// and only a body past that cap can end a page early.
const ROOT_BATCH_PAGE_MAX_ROWS = 10;
const ROOT_BATCH_PAGE_MAX_BODY_BYTES = ROOT_BATCH_PAGE_MAX_ROWS * ARCHIVE_MAX_JSON_BYTES;

// A leaf row carries one row of its batch body. Mirrors ask for 10000 leaves, and leaves of
// many batches can share a page, so no byte budget fits every honest page; this one matches
// the batch page and a page it ends early says capped so mirrors keep paging.
const ROOT_ROWS_PAGE_MAX_BYTES = ROOT_BATCH_PAGE_MAX_BODY_BYTES;

function bodyBytes(row, column) {
    const body = row && row[column];
    if (Buffer.isBuffer(body)) return body.length;
    return Buffer.byteLength(body == null ? '' : String(body), 'utf8');
}

// The id-ordered prefix whose bodies fit the budget. The first row is always kept so an
// oversized body is served alone and the cursor still moves past it.
function boundedRootBatchPage(rows, budget, column = 'body_json') {
    let bytes = 0;
    for (let i = 0; i < rows.length; i++) {
        bytes += bodyBytes(rows[i], column);
        if (i > 0 && bytes > budget) return rows.slice(0, i);
    }
    return rows;
}

// capped tells a consumer that this page stopped at the server bound, not at the end.
async function rootBatchPage(db, since, limit) {
    const asked = Math.min(limit, ROOT_BATCH_PAGE_MAX_ROWS);
    const fetched = await db.findAnchorRootBatchesAnchored(since, asked);
    const rows = boundedRootBatchPage(fetched, ROOT_BATCH_PAGE_MAX_BODY_BYTES);
    return { rows, capped: rows.length < fetched.length || (asked < limit && fetched.length === asked) };
}

async function rootRowsPage(db, since, limit) {
    const fetched = await db.findAnchorRootRowsAnchored(since, limit);
    const rows = boundedRootBatchPage(fetched, ROOT_ROWS_PAGE_MAX_BYTES, 'row_json');
    return { rows, capped: rows.length < fetched.length };
}

const ROOT_SNAPSHOT_READS = {
    anchor_root_batches: rootBatchPage,
    anchor_root_rows: rootRowsPage,
};

function mountAnchorRootSnapshots(app, ctx, helpers) {
    const { hub, logger, bigIntReplacer } = ctx;
    const { admissionHeightsForSnapshot, landedForSnapshot, pageQuery } = helpers;
    for (const [table, read] of Object.entries(ROOT_SNAPSHOT_READS)) {
        snapshotGet(app, '/hub-db/snapshot/' + table, async (req, res) => {
            try {
                const { limit, since, sent } = pageQuery(req, res); if (sent) return;
                const { rows, capped } = await read(hub.db, since, limit);
                res.type('json').send(JSON.stringify({ table, rows, count: rows.length, capped,
                    heights: admissionHeightsForSnapshot(), landed: landedForSnapshot(),
                    watermark: Math.floor(Date.now() / 1000), schema_version: HUB_SCHEMA_VERSION }, bigIntReplacer));
            } catch (err) {
                logger.error(nodeUtil.format('hub snapshot endpoint error:', err));
                res.status(500).json({ error: 'snapshot error' });
            }
        });
    }
}

module.exports = { mountAnchorRootSnapshots, ROOT_SNAPSHOT_TABLES: Object.keys(ROOT_SNAPSHOT_READS),
    boundedRootBatchPage, ROOT_BATCH_PAGE_MAX_ROWS, ROOT_BATCH_PAGE_MAX_BODY_BYTES, ROOT_ROWS_PAGE_MAX_BYTES };
