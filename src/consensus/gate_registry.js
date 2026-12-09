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
 * The hub's activation registry: every flag-day table this hub judges, as
 * (key, value) rows keyed '<stem>.<EXPORT>', the spelling the rules digest and
 * the signed GATES field already use. The carriers at the top of src/ keep
 * their predicates and read their tables from here, so a table lives in ONE
 * place per repo and a moved carrier can no longer read as "not yet active".
 *
 * This file is the ENTRY. The rows live in the part files under
 * gate_registry/: shared_rows_1.js to shared_rows_5.js are BYTE TWINS of
 * xchain-indexer/src/protocol_changes/shared_rows_1.js to _5.js (the SHARED
 * block every consumer of this platform judges), shared_rows.js is the twin
 * of the queue they write into and regtest_env.js the twin of the arming
 * grammar it reads, and core.js is the consumer core the other consumers copy
 * byte for byte. Copy with cp, prove with cmp: nothing in a twin is edited
 * here, and no key, spelling or order in the block changes inside a window.
 * hub_rows.js is the one part that is NOT a twin: the tables this hub alone
 * judges, queued into the same registry after the block.
 *
 * REGTEST ARMING is applied WHEN A ROW IS READ (shared_rows.js registerRows
 * installs it as the core's read overlay): each block row REGTEST_ARMING
 * lists commits a bare regtest entry, the registry stores that committed
 * table, and every get(), copy(), rows() and activeAt() arms the entry from
 * this process's environment as it stands at that moment. The bare reading is
 * the block literal and the armed reading is the venue's; a test that re-arms
 * sets the variable and re-requires the carrier, with no registry purge. The
 * environment object goes through config.env(), which hands back the live
 * process environment itself, read by reference at each read.
 *
 * Readers get(), copy(), has(), keys(), rows() and activeAt(). A miss THROWS a
 * RegistryMissError naming the key: a row a build lacks is a build defect and
 * never a network state. Nothing may add a row after this module loads.
 *
 ********************************************************************/

'use strict';

const hubConfig = require('../config');   // the environment's one home: lazy getters, nothing evaluated at load
const core = require('./gate_registry/core.js');
const { registerRows } = require('./gate_registry/shared_rows.js');
const { regtestHeight } = require('./gate_registry/regtest_env.js');

// The SHARED block, loaded for effect: each part queues its rows into
// shared_rows.js as it loads; registerRows() below replays them, in part
// order, into the one registry and installs the venue's regtest arming as
// its read overlay.
require('./gate_registry/shared_rows_1.js');
require('./gate_registry/shared_rows_2.js');
require('./gate_registry/shared_rows_3.js');
require('./gate_registry/shared_rows_4.js');
require('./gate_registry/shared_rows_5.js');

// HUB-ONLY GATES: the rows no other repo twins, queued after the block so the
// block's order is untouched. Every module SHARED_GATES names is an indexer
// twin or a shared carrier, so all 47 of the digest's value rows are in this
// registry: 46 in the block and the revive discriminator in hub_rows.js (its other 4 keys
// are admission FUNCTIONS, read from their carrier). The four hub-only activation files
// keep their literals and are not rows (decision D34); the governance snapshot
// lock, which lives under src/validators/, reads its table from here.
require('./gate_registry/hub_rows.js');

const { registry } = core;
registerRows(registry, hubConfig.env());

// HUB-ONLY REGTEST ARMING: the offer-list enforcement row is not in the block,
// so REGTEST_ARMING (a byte twin) cannot name it. The entry composes a second
// step over the block's overlay instead: a regtest venue arms the row from
// XC_OFFER_LIST_REGTEST_ACTIVATION at each read, by the same grammar, cached
// per raw value. Unset or refused leaves the committed (UNARMED) entry.
const OFFER_LIST_KEY = 'cross_chain/dex/offer_lists.CROSS_CHAIN_OFFER_LIST_ENFORCEMENT';
const blockOverlay = registry.overlay;
const env = hubConfig.env();
let offerListHit = null;
registry.setReadOverlay((key, table) => {
    const base = blockOverlay(key, table);
    if (key !== OFFER_LIST_KEY) return base;
    const raw = env.XC_OFFER_LIST_REGTEST_ACTIVATION;
    if (offerListHit && offerListHit.raw === raw && offerListHit.base === base) return offerListHit.value;
    const height = regtestHeight(raw, 0, 'OFFER LIST', 'XC_OFFER_LIST_REGTEST_ACTIVATION');
    const value = height === null ? base : Object.freeze(Object.assign({}, base, { regtest: height }));
    offerListHit = { raw, base, value };
    return value;
});

module.exports = {
    get: (key) => registry.get(key),
    copy: (key) => registry.copy(key),
    has: (key) => registry.has(key),
    keys: () => registry.keys(),
    rows: () => registry.rows(),
    activeAt: (key, network, coin, height, time) => registry.activeAt(key, network, coin, height, time),
    UNARMED: core.UNARMED,
    UNPINNED: core.UNPINNED,
    RegistryMissError: core.RegistryMissError,
};
