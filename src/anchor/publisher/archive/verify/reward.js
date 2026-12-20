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
 *
 * ANCHOR publisher - archived reward verification
 *
 * One archived reward row, re-derived field by field against the local reward rows and the
 * frozen or legacy anchor reward amount.
 *
 ********************************************************************/

'use strict';

const { resolveQuorumNetwork } = require('../../../quorum_network.js');
const ark = require('../../../anchor_reward_key.js');
const { legacyAnchorRewardAmount, frozenAnchorRewardAmount } = require('../../../reward_tracker.js');
const { getLogger } = require('../../../../observability');
const logger = getLogger();

module.exports = {

    // One archived reward row, re-derived field by field (see verifyArchiveAgainstLocal).
    async verifyArchivedReward(rr, archive){
        let tag = (rr && rr.reward_type) + '/#' + (rr && rr.round_number);
        if(!rr || !/^anchor_[A-Za-z_]+$/.test(String(rr.reward_type || ''))){
            logger.warn('StateAnchorPublisher: archive reward ' + tag + ' has a non-anchor reward_type; NOT signing');
            return false;
        }
        let pubkey = String(rr.validator_pubkey || '').toLowerCase();
        // Resolve the RECORD's network once, and use it for the
        // capability set AND both flag-day gates below.
        //
        // The gates read the archive's own network, the same one the capability-set
        // resolution on the next line uses, never `this.network`, the DEPLOYMENT
        // network, matching the record/mirror sites. On an unscoped hub
        // (network === '') a deployment-network gate resolves inactive, so this
        // verifier would expect the legacy operator-tunable amount while the leader
        // that built the row used the FROZEN derived constant, and a perfectly valid
        // archive would be refused signature (or, with the mismatch the other way, a
        // wrong amount signed). The activation constants themselves do not move; only
        // which network they are read for.
        let recordNetwork = resolveQuorumNetwork(archive, this.network);
        let set = await this.resolveCapabilitySet('oracle_publish', Number(rr.block_index), recordNetwork);
        if(!set.some(v => v.pubkey === pubkey)){
            logger.warn('StateAnchorPublisher: archive reward ' + tag + ' pubkey ' + pubkey.substring(0, 12) +
                         '... is not in the oracle_publish set at block ' + rr.block_index + '; NOT signing');
            return false;
        }
        let expectedAmount = this.expectedArchivedRewardAmount(rr, recordNetwork);
        if(expectedAmount !== null && String(rr.amount) !== expectedAmount){
            logger.warn('StateAnchorPublisher: archive reward ' + tag + ' amount ' + rr.amount +
                         ' != expected ' + expectedAmount + '; NOT signing');
            return false;
        }
        let mySource = this.hub.rewardTracker
            ? await this.hub.rewardTracker.resolveSourceByPubkey(pubkey, Number(rr.block_index))
            : null;
        if(!mySource || String(rr.source) !== mySource){
            logger.warn('StateAnchorPublisher: archive reward ' + tag + ' source ' + rr.source +
                         ' does not match our resolution (' + mySource + '); NOT signing');
            return false;
        }
        let local = await this.db.findValidatorRewardsByRewardType(String(rr.reward_type), Number(rr.round_number), ark.rewardRoundQualifier(rr.reward_type, rr.block_index));
        return this.archivedRewardAgreesWithLocal(rr, tag, pubkey, local);
    },

    // A derived reward (per-chain at/above the ANCHOR_REWARD flag-day,
    // anchor_archive at/above the ARCHIVE_REWARD flag-day) carries the FROZEN consensus
    // amount that every indexer credits and recovery restores; below each flag-day the
    // legacy operator-configured amount stands. Mirrors RewardTracker.recordAnchorReward
    // so a leader's own archived rows verify here.
    // The amount this hub expects on the row, or null when neither a frozen constant
    // nor a configured reward applies.
    expectedArchivedRewardAmount(rr, recordNetwork){
        const frozen = frozenAnchorRewardAmount(rr.reward_type, rr.block_index, recordNetwork);
        if(frozen !== null) return frozen;
        return this.hub.rewardTracker
            ? legacyAnchorRewardAmount(this.hub.rewardTracker.anchorReward)
            : null;
    },

    // Cross-check against ALL our own local rows for this (reward_type,
    // round_number, round_qualifier). The qualifier is the archive leg's
    // snapshot block: round_number is a reissuable MATCH_BATCH_SEQ, so without
    // it a rebase-reissued seq matched an OLDER archive's rows and this guard
    // refused to co-sign a perfectly valid archive.
    // Reward rows are written independently by every hub
    // from the same on-chain anchor-publish events, so an honest hub that
    // saw this round derives the SAME winner set. The table's UNIQUE key
    // is (validator_pubkey, round_number, reward_type, round_qualifier), so two pubkeys can
    // legitimately co-exist for one (reward_type, round_number) under a
    // transient failover double-publish: querying ALL rows tolerates that
    // window (the archived pubkey's own row is matched and verified) while
    // still rejecting a leader that credits a pubkey we never derived.
    //   - a row for the archived pubkey  -> amount/block must agree
    //   - rows exist but none is ours     -> divergence: this hub saw the
    //                                        round and credited a DIFFERENT
    //                                        winner, so the archived pubkey
    //                                        is a misattributed/inflated
    //                                        credit -> NOT signing
    //   - no rows at all                  -> late joiner; re-derivation
    //                                        above already bounds it
    // True unless our own rows for the round contradict the archived credit.
    archivedRewardAgreesWithLocal(rr, tag, pubkey, local){
        if(local && local.length > 0){
            let mine = local.find(r => String(r.validator_pubkey).toLowerCase() === pubkey);
            if(!mine){
                logger.warn('StateAnchorPublisher: archive reward ' + tag + ' credits ' + pubkey.substring(0, 12) +
                             '... but our local rows for this round credit ' +
                             local.map(r => String(r.validator_pubkey).substring(0, 12) + '...').join(',') +
                             '; NOT signing');
                return false;
            }
            if(String(mine.amount) !== String(rr.amount) ||
               (mine.block_index != null && Number(mine.block_index) !== Number(rr.block_index))){
                logger.warn('StateAnchorPublisher: archive reward ' + tag + ' diverges from our row (' +
                             String(mine.validator_pubkey).substring(0, 12) + '.../' + mine.amount + '/' + mine.block_index +
                             ' vs ' + pubkey.substring(0, 12) + '.../' + rr.amount + '/' + rr.block_index + '); NOT signing');
                return false;
            }
        } else {
            logger.info('StateAnchorPublisher: archive reward ' + tag + ' predates our local history; accepting on re-derivation alone');
        }
        return true;
    },

};
