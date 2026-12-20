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
 * ANCHOR publisher - archive verification against local rows
 *
 * Verifies matches, calls, rewards, capability_snapshots, bridge_transfers,
 * policy_snapshots, list_snapshots, state_checkpoints, price_snapshots and
 * price_tombstones against local rows, re-derived fields or cryptographic proof.
 * Checkpoints retain validator_signatures in comparisons, proofed price comparisons
 * omit consensus_proof and validator_count, and unsigned tombstones may pass on absence.
 * Per-kind rules live in bridge_policy/bridge_policy_verify.js,
 * list/list_snapshot_verify.js and checkpoint_price/checkpoint_price_verify.js.
 * A Byzantine leader cannot collect a quorum for rows honest hubs refuse.
 *
 ********************************************************************/

'use strict';

const canonicalForms = require('../canonical_forms.js');
const { archiveCapabilityWants } = require('./capability_wants.js');
const { archiveWithinRowCaps } = require('./archive_row_caps.js');
const { archivedSignaturesRefusal, unheldRowRefusal } = require('./unheld_row.js');
const { supersededBySeq } = require('../../checkpoint_engine/superseded_rule.js');
const { resolveQuorumNetwork } = require('../../quorum_network.js');
const swq = require('../../../consensus/stake_weighted_quorum.js');
const ark = require('../../anchor_reward_key.js');
const { legacyAnchorRewardAmount, frozenAnchorRewardAmount } = require('../../reward_tracker.js');
const { getLogger } = require('../../../observability');
const logger = getLogger();
const UNHELD_MATCH_STATUSES = Object.freeze(['finalized', 'retracted']);
const UNHELD_CALL_STATUSES = Object.freeze(['finalized', 'retracted']);
const ROW_VERIFY = Object.freeze([
    ['matches', 'verifyArchivedMatch'],
    ['calls', 'verifyArchivedCall'],
    ['bridge_transfers', 'verifyArchivedBridgeTransfer'],
    ['policy_snapshots', 'verifyArchivedPolicySnapshot'],
    ['list_snapshots', 'verifyArchivedListSnapshot'],
    ['state_checkpoints', 'verifyArchivedStateCheckpoint'],
    ['price_tombstones', 'verifyArchivedPriceTombstone'],
    ['rewards', 'verifyArchivedReward']
]);

function boundToWrapperNetwork(archive, wrapperNetwork){
    if(wrapperNetwork != null && archive && String(archive.network) === String(wrapperNetwork)) return true;
    logger.warn('StateAnchorPublisher: archive body network ' + String(archive && archive.network) +
                ' differs from wrapper network ' + String(wrapperNetwork) + '; NOT signing');
    return false;
}

function signaturesShapeOk(row, label){
    const refusal = archivedSignaturesRefusal(row);
    if(!refusal) return true;
    logger.warn('StateAnchorPublisher: archive ' + label + ' ' + refusal + '; NOT signing');
    return false;
}
module.exports = {

    // Every archived match's TERMS must byte-equal our own cross_chain_matches
    // row (every hub writes finalized matches, so the local DB is authoritative).
    // validator_signatures is EXCLUDED from the byte-comparison (each hub stores
    // its own collected sig set; membership/order differ per node) and instead
    // verified CRYPTOGRAPHICALLY: the archived sigs must reach 2f+1 of OUR OWN
    // resolved cross_chain set over the XMATCH canonical (strictly stronger than
    // comparing local copies). Capability sets must exactly equal our own
    // resolution (set equality, not subset, so a leader can neither inject a
    // fake validator nor omit a real one).
    //
    // Callers pass the block and network of their own byte-matched wrapper row. The block picks the
    // required wrapper group; the network must be present and equal the body's, as it picks recovery's quorum rules.
    async verifyArchiveAgainstLocal(archive, wrapperSnapshotBlock, wrapperNetwork){
        return (await this.verifyArchiveRows(archive, wrapperSnapshotBlock, wrapperNetwork)).ok;
    },

    // Verify every independently addressable row. Deterministic failures are returned
    // together so one bad row cannot hide the good rows behind it in array order.
    async verifyArchiveRows(archive, wrapperSnapshotBlock, wrapperNetwork){
        if(!boundToWrapperNetwork(archive, wrapperNetwork)) return { ok: false, refused: [] };
        if(!archiveWithinRowCaps(archive, logger)) return { ok: false, refused: [] };
        const refused = [];
        let unaddressedFailure = false;
        for(const [kind, method] of ROW_VERIFY){
            for(const row of (archive[kind] || [])){
                this._archiveVerificationReason = null;
                this._archiveVerificationQuarantinable = true;
                let accepted = false;
                try { accepted = await this[method](row, archive); }
                catch(e){ this._archiveVerificationReason = 'has malformed shape'; }
                if(accepted) continue;
                if(this._archiveVerificationQuarantinable === false){ unaddressedFailure = true; continue; }
                const key = this.archiveRowKey(kind, row);
                if(!key){ unaddressedFailure = true; continue; }
                refused.push({
                    kind, key, row,
                    reason: this._archiveVerificationReason || kind.replaceAll('_', ' ') + ' fails deterministic verification'
                });
            }
        }
        const checkpoints = archive.state_checkpoints || [];
        // Match both the builder's deferral rule and recovery's refusal rule.
        for(const checkpoint of checkpoints){
            const supersedingSeq = supersededBySeq(checkpoint, checkpoints);
            if(supersedingSeq === null) continue;
            logger.warn('StateAnchorPublisher: archive checkpoint ' + checkpoint.chain + '/' +
                        checkpoint.network + '/' + checkpoint.checkpoint_seq +
                        ' is superseded by seq ' + supersedingSeq + ' in the same archive; NOT signing');
            return { ok: false, refused: [] };
        }
        this._archiveVerificationReason = null;
        if(!(await this.verifyArchivedPriceSnapshots(archive.price_snapshots || [], archive))){
            // Price agreement can fail while a follower is waiting for the same round
            // to re-land. It is a timing deferral, never deterministic quarantine evidence.
            unaddressedFailure = true;
        }
        const groups = this.archivedSnapshotGroups(archive);
        if(!groups) return { ok: false, refused };
        if(!this.seedRequiredSnapshotGroups(groups, archive, wrapperSnapshotBlock)) return { ok: false, refused };
        const snapshotsOk = await this.verifyArchivedSnapshotGroups(groups, archive);
        return { ok: refused.length === 0 && !unaddressedFailure && snapshotsOk, refused };
    },

    // One archived match against our own row and the cross_chain set at its block.
    async verifyArchivedMatch(am){
        if(!signaturesShapeOk(am, 'match ' + String(am && am.match_id).substring(0, 16) + '...')) return false;
        let rows = await this.db.getCrossChainMatchByMatchId(am.match_id);
        if(rows && rows.length > 0){
            let localTerms    = canonicalForms.serializeMatch(rows[0]);
            let archivedTerms = Object.assign({}, am);
            // id is per-hub bookkeeping (each hub assigns its own AUTO_INCREMENT
            // cursor); the leader archives ITS id as provenance only (ordering
            // is (snapshot_block, match_id)/(snapshot_block, call_id)), so
            // followers must not byte-compare it, like validator_signatures.
            delete localTerms.id;
            delete archivedTerms.id;
            delete localTerms.validator_signatures;
            delete archivedTerms.validator_signatures;
            if(JSON.stringify(localTerms) !== JSON.stringify(archivedTerms)){
                logger.warn("StateAnchorPublisher: archive match " + String(am.match_id).substring(0, 16) +
                             "... TERMS differ from our row; local " + JSON.stringify(localTerms).substring(0, 120) +
                             " vs archived " + JSON.stringify(archivedTerms).substring(0, 120));
                return false;
            }
        } else {
            // A row we never wrote: it predates this hub joining the
            // federation (a late joiner has no copy of earlier history).
            // The cryptographic bar below (archived sigs reaching 2f+1 of
            // OUR OWN resolved cross_chain set at the row's snapshot_block)
            // is the same proof full-parse recovery accepts, so absence is
            // not divergence. A forged row cannot carry those signatures.
            const refusal = unheldRowRefusal(am, canonicalForms.serializeMatch(am), UNHELD_MATCH_STATUSES);
            if(refusal){
                this._archiveVerificationQuarantinable = false;
                logger.warn('StateAnchorPublisher: archive match ' + String(am.match_id).substring(0, 16) +
                            '... ' + refusal + '; NOT signing');
                return false;
            }
            logger.info('StateAnchorPublisher: archive match ' + String(am.match_id).substring(0, 16) +
                        '... predates our local history; accepting on signature quorum alone');
        }

        let set  = await this.resolveCapabilitySet('cross_chain', Number(am.snapshot_block), resolveQuorumNetwork(am, this.network));
        let sigs = this.parseSigs(am.validator_signatures);
        if(!this.quorumVerified(this.matchCanonical(am), sigs, set, swq.isStakeWeightedQuorumActive(Number(am.snapshot_block), resolveQuorumNetwork(am, this.network)))){   // RECORD network
            logger.warn('StateAnchorPublisher: archive match ' + String(am.match_id).substring(0, 16) +
                         '... fails signature quorum against the cross_chain set at block ' + am.snapshot_block);
            return false;
        }
        return true;
    },

    // One archived XCALL relay record, the same way.
    async verifyArchivedCall(ac){
        if(!signaturesShapeOk(ac, 'call ' + String(ac && ac.call_id).substring(0, 16) +
           '... (' + String(ac && ac.phase) + ')')) return false;
        let rows = await this.db.getCrossChainCallByCallIdAndPhase(ac.call_id, ac.phase);
        if(rows && rows.length > 0){
            let localTerms    = canonicalForms.serializeCall(rows[0]);
            let archivedTerms = Object.assign({}, ac);
            delete localTerms.id;                       // per-hub cursor; see the match loop
            delete archivedTerms.id;
            delete localTerms.validator_signatures;
            delete archivedTerms.validator_signatures;
            if(JSON.stringify(localTerms) !== JSON.stringify(archivedTerms)){
                logger.warn("StateAnchorPublisher: archive call " + String(ac.call_id).substring(0, 16) +
                             "... (" + ac.phase + ") TERMS differ from our row; local " + JSON.stringify(localTerms).substring(0, 160) +
                             " vs archived " + JSON.stringify(archivedTerms).substring(0, 160));
                return false;
            }
        } else {
            const refusal = unheldRowRefusal(ac, canonicalForms.serializeCall(ac), UNHELD_CALL_STATUSES);
            if(refusal){
                this._archiveVerificationQuarantinable = false;
                logger.warn('StateAnchorPublisher: archive call ' + String(ac.call_id).substring(0, 16) +
                            '... (' + ac.phase + ') ' + refusal + '; NOT signing');
                return false;
            }
            logger.info('StateAnchorPublisher: archive call ' + String(ac.call_id).substring(0, 16) +
                        '... (' + ac.phase + ') predates our local history; accepting on signature quorum alone');
        }

        let set  = await this.resolveCapabilitySet('cross_chain', Number(ac.snapshot_block), resolveQuorumNetwork(ac, this.network));
        let sigs = this.parseSigs(ac.validator_signatures);
        if(!this.quorumVerified(this.callCanonical(ac), sigs, set, swq.isStakeWeightedQuorumActive(Number(ac.snapshot_block), resolveQuorumNetwork(ac, this.network)))){   // RECORD network
            logger.warn('StateAnchorPublisher: archive call ' + String(ac.call_id).substring(0, 16) +
                         '... (' + ac.phase + ') fails signature quorum against the cross_chain set at block ' + ac.snapshot_block);
            return false;
        }
        return true;
    },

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
        // Key rows on `pubkey|source` so distinct delegations remain distinct.
        // Reject repeated keys because recovery retains both rows and uses the first
        // source weight, while overwriting here would verify the last row.
    archivedSnapshotGroups(archive){
    const groups = new Map();            // block|capability -> Map<pubkey|source, {amount, source}>
    for(const s of (archive.capability_snapshots || [])){
        if(!s || !Number.isSafeInteger(s.snapshot_block) || s.snapshot_block < 0 || typeof s.capability !== 'string'){
            logger.warn('StateAnchorPublisher: archive capability_snapshots has malformed group identity; NOT signing');
            return null;
        }
        const key = s.snapshot_block + '|' + s.capability;
        if(!groups.has(key)){
            const rows = new Map(); rows.snapshotBlock = s.snapshot_block; rows.capability = s.capability;
            groups.set(key, rows);
        }
        const sSource = String(s.source != null ? s.source : '');
        const rowKey = String(s.signing_pubkey).toLowerCase() + '|' + sSource;
        const group = groups.get(key);
        if(group.has(rowKey)){
            logger.warn('StateAnchorPublisher: archive capability_snapshots repeats row ' + key + '|' +
                        String(s.signing_pubkey).substring(0, 12) + '...|' + sSource + '; NOT signing');
            return null;
        }
        group.set(rowKey, { amount: String(s.amount), source: sSource });
    }
        return groups;
    },
    // Seed missing required groups because an honest empty set emits no rows, then resolve
    // that empty group locally. Reject every extra attacker-supplied group.
    seedRequiredSnapshotGroups(groups, archive, wrapperSnapshotBlock){
    // The builder derives its groups from this same list, so a kind is demanded exactly where it is emitted
    let wants = archiveCapabilityWants(archive, wrapperSnapshotBlock, p => this.isSignatureProofedPrice(p));
    const required = new Set();
    for(let w of wants){
        // An honest builder always emits a finite height; a non-numeric one is a
        // malformed archive, and letting it through would resolve a NaN-keyed set.
        if(!Number.isFinite(Number(w.block))){
            logger.warn('StateAnchorPublisher: archive requires a ' + w.capability +
                         ' snapshot group at a non-numeric block (' + w.block + '); NOT signing');
            return false;
        }
        let key = Number(w.block) + '|' + w.capability;
        required.add(key);
        if(!groups.has(key)){
            const rows = new Map(); rows.snapshotBlock = Number(w.block); rows.capability = w.capability;
            groups.set(key, rows);
        }
    }
    for(const key of groups.keys()) if(!required.has(key)){
        logger.warn('StateAnchorPublisher: archive has unexpected snapshot group ' + key + '; NOT signing');
        return false;
    }
        return true;
    },

    // Every group, present or seeded, must equal our own resolution of that set.
    async verifyArchivedSnapshotGroups(groups, archive){
    for(let [key, archived] of groups){
        let resolved = await this.resolveCapabilitySet(archived.capability, archived.snapshotBlock,
            resolveQuorumNetwork(archive, this.network));
        if(resolved.length !== archived.size){
            logger.warn("StateAnchorPublisher: archive snapshot group " + key + " size " + archived.size +
                         " differs from our resolution (" + resolved.length + ")");
            return false;
        }
        for(let v of resolved){
            let vSource = String(v.source != null ? v.source : '');
            let a = archived.get(v.pubkey + '|' + vSource);
            if(!a || a.amount !== v.amount || a.source !== vSource){
                logger.warn("StateAnchorPublisher: archive snapshot group " + key + " diverges for pubkey " +
                             v.pubkey.substring(0, 12) + "... (local amount/source " + v.amount + "/" + vSource +
                             ", archived " + (a ? (a.amount + "/" + a.source) : "<absent>") + ")");
                return false;
            }
        }
    }
    return true;
    }

};
