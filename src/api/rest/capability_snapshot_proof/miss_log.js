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
 **********************************************************************/

'use strict';

// Diagnose a requested snapshot that the hub never checkpointed without flooding the
// log on every mirror retry. Each snapshot block has an exponential warning cadence,
// capped at one hour. A block whose rows all have a NULL btc_chain_id goes directly to
// the hourly cadence because no non-regtest checkpoint search can ever select it.
// Diagnostic only: this helper never changes the response and never throws.

const { getLogger } = require('../../../observability');

const MISS_LOG_INTERVAL_MS = 60000;
const MISS_LOG_MAX_INTERVAL_MS = 60 * 60 * 1000;
const MISS_LOG_MAX_BLOCKS = 64;

async function readStampSummary(db, snapshotBlock) {
    let total = 0;
    let nullRows = 0;
    let stamped = 'unknown';
    if (db && typeof db.countCapabilitySnapshotChainIdStamps === 'function') {
        const rows = await db.countCapabilitySnapshotChainIdStamps(snapshotBlock);
        const row = Array.isArray(rows) && rows.length ? rows[0] : null;
        if (row) {
            total = Number(row.rows_total || 0);
            nullRows = Number(row.rows_null || 0);
            stamped = nullRows + ' of ' + total + ' row(s) with NULL btc_chain_id';
        }
    }
    return { allNull: total > 0 && nullRows === total, stamped, total };
}

function warning(checkpointBlock, snapshotBlock, summary) {
    const prefix = 'CapabilitySnapshotProof: no snapshot_checkpoints row at BTC block ' +
        checkpointBlock + ' for snapshot_block ' + snapshotBlock +
        ' (answering SNAPSHOT_NOT_YET_CHECKPOINTED); capability_snapshots at that block: ';
    if (!summary.allNull) return prefix + summary.stamped;
    return prefix + 'all ' + summary.total + ' row(s) have NULL btc_chain_id and cannot be ' +
        'checkpointed on a non-regtest network';
}

function createMissLog(options = {}) {
    const intervalMs = options.intervalMs || MISS_LOG_INTERVAL_MS;
    const maxIntervalMs = options.maxIntervalMs || MISS_LOG_MAX_INTERVAL_MS;
    const now = options.now || (() => Date.now());
    const logger = options.logger || getLogger();
    const lastLogged = new Map();

    function remember(snapshotBlock, state) {
        lastLogged.delete(snapshotBlock);
        lastLogged.set(snapshotBlock, state);
        while (lastLogged.size > MISS_LOG_MAX_BLOCKS) lastLogged.delete(lastLogged.keys().next().value);
    }

    async function report(db, snapshotBlock, checkpointBlock) {
        try {
            const at = now();
            const prior = lastLogged.get(snapshotBlock);
            if (prior && at - prior.at < prior.intervalMs) return false;
            remember(snapshotBlock, { at, intervalMs: prior ? prior.intervalMs : intervalMs });
            const summary = await readStampSummary(db, snapshotBlock);
            const reason = summary.allNull ? 'all-null' : 'not-checkpointed';
            const repeated = prior && prior.reason === reason;
            const nextInterval = summary.allNull ? maxIntervalMs :
                Math.min(maxIntervalMs, repeated ? prior.intervalMs * 2 : intervalMs);
            remember(snapshotBlock, { at, intervalMs: nextInterval, reason });
            logger.warn(warning(checkpointBlock, snapshotBlock, summary));
            return true;
        } catch (error) {
            return false;
        }
    }

    return { report };
}

module.exports = { createMissLog, MISS_LOG_INTERVAL_MS, MISS_LOG_MAX_INTERVAL_MS };
