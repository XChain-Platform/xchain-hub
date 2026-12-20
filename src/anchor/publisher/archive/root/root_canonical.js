/*********************************************************************
 *
 * Copyright © 2025-2026 Dankest, LLC
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * XChain Hub - row-root wrapper canonical
 *
 ********************************************************************/

'use strict';

const checkpointForms = require('../../../checkpoint_engine/canonical_forms.js');
const { hasSupersedeFields } = require('../../../checkpoint_engine/supersede_suffix.js');
const eq = require('../../../../consensus/equivocation_header.js');
const { rootArchiveSuffix } = require('../../fold/wrapper_canonical.js');
const { ROOT_ROUND_MARKER } = require('../../constants.js');

function rootArchiveRoundId(checkpoint, batchSeq){
    return checkpointForms.archiveRoundId(checkpoint, batchSeq) + '|' + ROOT_ROUND_MARKER;
}

function rootArchiveCanonical(checkpoint, batchSeq, rowCount, matchCount, rowRoot){
    if(hasSupersedeFields(checkpoint))
        throw new Error('root wrapper checkpoint carries supersession fields');
    const raw = checkpointForms.rawCanonicalCheckpoint(checkpoint) +
        checkpointForms.checkpointRootSuffix(checkpoint) + rootArchiveSuffix({
            MATCH_BATCH_SEQ: batchSeq, ROW_COUNT: rowCount,
            MATCH_COUNT: matchCount, ROW_ROOT: rowRoot
        });
    if(eq.isEquivHeaderActive(checkpoint.snapshot_block, checkpoint.network))
        return eq.buildEquivCanonical(eq.ENGINE_TAGS.CHECKPOINT,
            rootArchiveRoundId(checkpoint, batchSeq), 0, raw);
    return raw;
}

module.exports = { rootArchiveCanonical, rootArchiveRoundId };
