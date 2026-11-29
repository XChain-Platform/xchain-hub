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
 * State checkpoint indexer divergence details
 *
 ********************************************************************/

'use strict';

const DIVERGENCE_FIELDS = ['network', 'block_index', 'block_hash', 'ledger_hash', 'actions_hash', 'contract_hash',
    'state_root', 'state_root_version', 'block_merkle_root', 'block_merkle_version'];

// Name the signed fields where the proposal and the indexer block differ.
function divergentFields(cp, bh){
    const norm = (v) => (v == null ? '' : String(v).toLowerCase());
    const diff = DIVERGENCE_FIELDS.filter((f) => norm(cp[f]) !== norm(bh[f]));
    return diff.length ? 'differs on ' + diff.join(',') : 'canonical differs';
}

module.exports = { divergentFields };
