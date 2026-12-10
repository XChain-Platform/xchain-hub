'use strict';

// Copyright © 2025-2026 Dankest, LLC
// SPDX-License-Identifier: AGPL-3.0-or-later

const { HUB_SCHEMA_VERSION } = require('../../../hub_schema_version.js');
const { advanceCursor } = require('../price_round_groups.js');
const { catchupError } = require('./request_policy.js');

const LARGE_TABLE = 'price_snapshots';

function catchupWalkKey(peer, table) {
    return peer + '\u0000' + table;
}

function tablesInCatchupOrder(tables) {
    const ordered = [];
    const large = [];
    for (const table of tables) {
        if (table === LARGE_TABLE) large.push(table);
        else ordered.push(table);
    }
    return ordered.concat(large);
}

function beginWalkResume(resumeCursors, peer, table) {
    const resumeKey = catchupWalkKey(peer, table);
    const hadResume = resumeCursors.has(resumeKey);
    const cursor = hadResume ? resumeCursors.get(resumeKey) : 0;
    return {
        resumeKey, cursor,
        safeCursor: hadResume ? cursor : undefined
    };
}

function invalidateWalkResume(resumeCursors, walk) {
    walk.resumeInvalidated = true;
    resumeCursors.delete(walk.resumeKey);
}

function saveAbortedWalkResume(resumeCursors, walk, safeCursor) {
    if (!walk.resumeInvalidated && safeCursor !== undefined)
        resumeCursors.set(walk.resumeKey, safeCursor);
}

async function processWalkPages(catchup, walk) {
    for (;;) {
        const page = await catchup.fetchPageWithResize(walk);
        if (!page || page.table !== walk.table || !Array.isArray(page.rows)) {
            invalidateWalkResume(catchup.resumeCursors, walk);
            throw catchupError('Invalid snapshot page for ' + walk.table, 'CATCHUP_INVALID_PAGE');
        }
        // A peer with another schema cannot prove what follows the saved cursor.
        if (page.schema_version !== HUB_SCHEMA_VERSION) {
            invalidateWalkResume(catchup.resumeCursors, walk);
            throw catchupError('Snapshot page for ' + walk.table + ' has schema_version ' + page.schema_version +
                ', expected ' + HUB_SCHEMA_VERSION, 'CATCHUP_SCHEMA_MISMATCH');
        }
        const full = page.rows.length >= walk.limit;
        await catchup.processBatch(walk, page.rows);
        walk.cursor = advanceCursor(walk.cursor, page.rows);
        if (walk.roundGroups.size === 0 && (!walk.pool || walk.pool.size === 0)) {
            walk.safeCursor = walk.cursor;
        }
        if (!full) return;
    }
}

module.exports = {
    beginWalkResume, catchupWalkKey, processWalkPages, saveAbortedWalkResume, tablesInCatchupOrder
};
