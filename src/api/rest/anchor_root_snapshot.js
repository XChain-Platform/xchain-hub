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
const { snapshotGet } = require('./snapshot_concurrency_gate');

const ROOT_SNAPSHOT_READS = {
    anchor_root_batches: (db, since, limit) => db.findAnchorRootBatchesAnchored(since, limit),
    anchor_root_rows: (db, since, limit) => db.findAnchorRootRowsAnchored(since, limit),
};

function mountAnchorRootSnapshots(app, ctx, helpers) {
    const { hub, logger, bigIntReplacer } = ctx;
    const { admissionHeightsForSnapshot, landedForSnapshot, pageQuery } = helpers;
    for (const [table, read] of Object.entries(ROOT_SNAPSHOT_READS)) {
        snapshotGet(app, '/hub-db/snapshot/' + table, async (req, res) => {
            try {
                const { limit, since, sent } = pageQuery(req, res); if (sent) return;
                const rows = await read(hub.db, since, limit);
                res.type('json').send(JSON.stringify({ table, rows, count: rows.length,
                    heights: admissionHeightsForSnapshot(), landed: landedForSnapshot(),
                    watermark: Math.floor(Date.now() / 1000), schema_version: HUB_SCHEMA_VERSION }, bigIntReplacer));
            } catch (err) {
                logger.error(nodeUtil.format('hub snapshot endpoint error:', err));
                res.status(500).json({ error: 'snapshot error' });
            }
        });
    }
}

module.exports = { mountAnchorRootSnapshots, ROOT_SNAPSHOT_TABLES: Object.keys(ROOT_SNAPSHOT_READS) };
