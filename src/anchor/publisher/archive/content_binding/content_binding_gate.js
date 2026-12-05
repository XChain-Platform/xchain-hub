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
 * Archive v1 content-binding activation.
 *
 ********************************************************************/

'use strict';

const gateRegistry = require('../../../../consensus/gate_registry');

const V1_ARCHIVE_CONTENT_BINDING_GATE =
    'anchor/publisher/archive/content_binding/content_binding_gate.V1_ARCHIVE_CONTENT_BINDING_ACTIVATION';

function v1ArchiveContentBindingActive(snapshotBlock, network){
    if(!Number.isSafeInteger(snapshotBlock) || snapshotBlock < 0) return false;
    return gateRegistry.activeAt(
        V1_ARCHIVE_CONTENT_BINDING_GATE, network, 'BTC', snapshotBlock, null);
}

module.exports = {
    V1_ARCHIVE_CONTENT_BINDING_GATE,
    v1ArchiveContentBindingActive
};
