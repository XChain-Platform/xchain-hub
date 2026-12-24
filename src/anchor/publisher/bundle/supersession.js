/*********************************************************************
 *
 * Copyright © 2025-2026 Dankest, LLC
 * Based on XChain Platform by Dankest, LLC - https://dankest.llc
 *
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 **********************************************************************
 *
 * ANCHOR publisher - bundle supersession gates
 *
 ********************************************************************/

'use strict';

const checkpointForms = require('../../checkpoint_engine/canonical_forms.js');
const gate = require('./marker_wire.js');

module.exports = {

    supersessionMarkerActive: gate.supersessionMarkerActive,

    supersessionMarkersArmed(){
        return gate.supersessionMarkersArmed(this.network);
    },

    hasSupersessionMarker(rows){
        return (rows || []).some(gate.supersessionMarkerActive);
    },

    sectionCommitmentActive(row){
        return checkpointForms.isCheckpointCommitmentActive(row);
    },

    commitmentFloorBlock(network){
        return checkpointForms.checkpointCommitmentFloor(network);
    }

};
