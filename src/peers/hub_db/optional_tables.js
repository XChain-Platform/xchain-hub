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
 * XChain Hub - hub DB mirror tables served only on request
 *
 * A mirror consumer names the optional tables it can apply on its subscribe URL
 * (/hub-db/subscribe?optional=anchor_root_batches,anchor_root_rows). Only such a
 * socket receives their live rows and their ready-frame ceilings, and its ready
 * frame lists the ones this hub serves under optional_tables. A consumer that
 * asks for nothing (every release built before these tables) gets exactly the
 * stream and ready frame it always did, so adding a table here needs no hub
 * schema version change: strict schema equality would otherwise stall every
 * consumer on the other side of a rolling upgrade.
 *
 ********************************************************************/

'use strict';

const OPTIONAL_MIRROR_TABLES = Object.freeze(['anchor_root_batches', 'anchor_root_rows']);

function isOptionalMirrorTable(table) {
    return OPTIONAL_MIRROR_TABLES.includes(table);
}

// The optional tables a subscribe request asked for, in OPTIONAL_MIRROR_TABLES order.
// An unknown name is ignored rather than refused, so a newer consumer that asks for a
// table this hub does not serve still subscribes and reads its absence from the ready frame.
function requestedOptionalTables(req) {
    const raw = (req && typeof req.url === 'string') ? req.url : '';
    const q = raw.indexOf('?');
    if (q === -1) return new Set();
    const named = new Set();
    for (const value of new URLSearchParams(raw.slice(q + 1)).getAll('optional'))
        for (const name of value.split(',')) named.add(name.trim());
    return new Set(OPTIONAL_MIRROR_TABLES.filter(table => named.has(table)));
}

function subscriberWants(ws, table) {
    if (!isOptionalMirrorTable(table)) return true;
    return !!ws && ws._hubOptionalTables instanceof Set && ws._hubOptionalTables.has(table);
}

module.exports = { OPTIONAL_MIRROR_TABLES, isOptionalMirrorTable, requestedOptionalTables, subscriberWants };
