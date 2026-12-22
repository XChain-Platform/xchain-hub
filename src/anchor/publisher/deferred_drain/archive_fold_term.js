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
 * ANCHOR publisher - archive fold term in the deferred reward drain
 *
 * Judges a reward entry's anchors the way the indexer does once legacy
 * anchor_archive rewards have ended.
 *
 ********************************************************************/

'use strict';

const {
    ATTESTED_VERSIONS, REWARD_FAMILY_VERSIONS, isRewardCandidateRow, judgeAnchors
} = require('../../anchor_proof_binding.js');
const { activeAt } = require('../../../consensus/gate_registry.js');

// The archive fold term ends legacy anchor_archive rewards where both gates are active.
const ANCHOR_ARCHIVE_FOLD_TERM_GATE = 'anchor_archive_fold_term_activation.ANCHOR_ARCHIVE_FOLD_TERM_ACTIVATION';
const ANCHOR_FOLD_GATE = 'anchor_fold_activation.ANCHOR_FOLD_ACTIVATION';

// Is the archive fold term in force for this network, chain domain and height?
function archiveTermActive(network, coin, height){
    let termActive = activeAt(ANCHOR_ARCHIVE_FOLD_TERM_GATE, network, coin, height, null);
    let foldActive = activeAt(ANCHOR_FOLD_GATE, network, coin, height, null);
    return termActive && foldActive;
}

// The indexer proof client's archiveRowTerminated: a candidate archive row landed on DOGE past the term.
function archiveRowTerminated(a, e){
    if(String(e.rewardType) !== 'anchor_archive') return false;
    if(!REWARD_FAMILY_VERSIONS.archive.includes(Number(a.version))) return false;
    let network = String(e.network || '');
    let publisher = String(e.publisher || '').toLowerCase();
    if(!isRewardCandidateRow(a, network, publisher, e.replayNodeClass)) return false;
    return archiveTermActive(network, 'DOGE', a.block_index_doge);
}

// Judge anchors as the indexer does before it mints: the BTC derive refuses an anchor_archive
// reward whose snapshot block is past the term, and the DOGE proof client screens terminated
// archive rows, so a screened-only set that would stay unknown is rejected instead.
function judgeDrainAnchors(anchors, e){
    if(String(e.rewardType) === 'anchor_archive' &&
       archiveTermActive(String(e.network || ''), 'BTC', e.snapshotBlock)) return 'rejected';
    let screened = false;
    let proofRows = anchors.filter((a) => {
        if(!archiveRowTerminated(a, e)) return true;
        screened = true;
        return false;
    });
    let verdict = judgeAnchors(proofRows, e);
    // Screened archive rows still count as attested evidence
    if(screened && verdict === 'unknown' &&
       !proofRows.some(a => ATTESTED_VERSIONS.includes(Number(a.version)))) return 'rejected';
    return verdict;
}

module.exports = { archiveTermActive, judgeDrainAnchors };
