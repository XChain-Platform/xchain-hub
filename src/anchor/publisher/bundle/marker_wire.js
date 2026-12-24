/*********************************************************************
 *
 * Copyright © 2025-2026 Dankest, LLC
 * Based on XChain Platform by Dankest, LLC - https://dankest.llc
 *
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 **********************************************************************
 *
 * ANCHOR publisher - supersession marker wire gate
 *
 ********************************************************************/

'use strict';

const gateRegistry = require('../../../consensus/gate_registry.js');

// The ANCHOR wire byte of a bundle whose sections carry supersession marker fields.
const MARKER_BUNDLE_VERSION = 4;
const SUPERSESSION_MARKER_GATE =
    'anchor_supersession_marker_activation.ANCHOR_SUPERSESSION_MARKER_ACTIVATION';

// Is the marker wire in force on this network at this BTC snapshot block?
function markerWireActive(network, snapshotBlock){
    return gateRegistry.activeAt(SUPERSESSION_MARKER_GATE, String(network || ''), 'BTC',
        Number(snapshotBlock), null);
}

// A marker the gate admits. Half a pair is malformed and never rides a bundle.
function supersessionMarkerActive(row){
    return row.supersedes_from != null && row.rules_digest != null &&
        markerWireActive(row.network, row.snapshot_block);
}

function supersessionMarkersArmed(network){
    return gateRegistry.activeAt(SUPERSESSION_MARKER_GATE, String(network || ''), 'BTC',
        gateRegistry.UNARMED - 1, null);
}

module.exports = { MARKER_BUNDLE_VERSION, markerWireActive, supersessionMarkerActive, supersessionMarkersArmed };
