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
 * ANCHOR publisher - archived checkpoint and price verification
 *
 ********************************************************************/

'use strict';

const { resolveQuorumNetwork } = require('../../../quorum_network.js');
const checkpointForms = require('../../../checkpoint_engine/canonical_forms.js');
const {
    archivedSignaturesRefusal, reserializeRefusal, priceKeyFold, samePriceKey
} = require('../unheld_row.js');
const { unheldHeightRefusal } = require('../verify/unheld_height.js');
const { priceRecoveryRefusal } = require('./price_recovery_shape.js');
const { SOURCE_CHAINS } = require('../../../../oracle/price_aggregator/source_chains.js');
const roundBandLib = require('../../../../oracle/oracle_round_band.js');
const swq = require('../../../../consensus/stake_weighted_quorum.js');
const { getLogger } = require('../../../../observability');
const logger = getLogger();

const HEX64 = /^[0-9a-f]{64}$/;
const UNSIGNED_BELOW_GATE_ROOT_KEYS = [
    'state_root', 'state_root_version', 'block_merkle_root', 'block_merkle_version'
];

function withoutKeys(row, keys){
    const out = Object.assign({}, row);
    for(const key of keys) delete out[key];
    return out;
}

function sameRowExcept(local, archived, keys){
    return JSON.stringify(withoutKeys(local, keys)) ===
        JSON.stringify(withoutKeys(archived, keys));
}

// Keep validator_signatures in the checkpoint compare, unlike the other kinds: the set is
// written into the DOGE anchor body, which every co-signer rebuilds from its own rows, so
// anchoring already requires identical sets on every hub. The quorum check is the proof.
function sameRow(local, archived){
    return sameRowExcept(local, archived, ['id']);
}

// Record that a row this hub never held was accepted on its proof alone (a late joiner).
function logUnheld(subject, basis){
    logger.info('StateAnchorPublisher: archive ' + subject +
                ' predates our local history; accepting on ' + basis + ' alone');
}

// Keep batch_block_time in the compare: no signature covers it, so this is the follower's only check.
// A follower whose batch ingest lags (0 or a later landing) refuses an honest round, as finalized_apply
// does; the row re-pends when its stamp changes, but a self-finalized row keeps an orphaned landing's stamp.
// consensus_proof, validator_count and the three chain-shape columns are hub-local: hubs hold different
// signature subsets, while producer and pushed writers retain different chain provenance. The quorum check
// below proves the signed fields. reference_chain is separately restricted to a known chain because recovery
// restores it, while recovery discards source_chain and source_action_index.
function samePriceRow(local, archived, signatureProofed){
    const keys = signatureProofed
        ? ['id', 'consensus_proof', 'validator_count',
            'reference_chain', 'source_chain', 'source_action_index']
        : ['id'];
    return sameRowExcept(local, archived, keys);
}

// A PRICE v0 pushed from a landing chain retains that chain on both provenance
// columns. A producer row instead carries the signed BTC reference and no source
// action. The archive may replace the former only after its producer proof verifies.
function isPushedPriceRow(row){
    return Boolean(row) && String(row.status) === 'finalized' &&
        row.reference_chain === row.source_chain && row.source_action_index != null &&
        Number(row.push_generation) > 0 &&
        typeof row.consensus_proof === 'string' && row.consensus_proof.startsWith('[');
}

function isProducerArchiveRow(row){
    return Boolean(row) && String(row.status) === 'finalized' && row.reference_chain === 'BTC' &&
        row.source_chain !== row.reference_chain && row.source_action_index == null &&
        typeof row.consensus_proof === 'string' && row.consensus_proof.startsWith('[');
}

// Keep every ordinary signed-row comparison strict, including reference_block. The
// sole adoption exception is a pushed row whose other signed and unsigned archive
// fields agree; its landing-chain reference_block is precisely the stale shape being
// replaced by the quorum-proved producer row.
function pushedAdoptionCandidate(pub, local, archived){
    if(!isPushedPriceRow(local) || !isProducerArchiveRow(archived)) return false;
    return sameRowExcept(pub.serializePriceSnapshot(local), archived,
        ['id', 'consensus_proof', 'validator_count',
        'reference_block', 'reference_chain', 'source_chain', 'source_action_index']);
}

function findHeldPriceRow(held, archived, signatureProofed){
    const local = (held || []).find(candidate => samePriceKey(candidate, archived));
    if(signatureProofed && local && String(local.status) === 'skipped') return null;
    return local;
}

function hasHeldLivePriceRow(held, archived){
    return (held || []).some(candidate =>
        samePriceKey(candidate, archived) &&
        String(candidate.status) !== 'skipped');
}

function priceGroupKey(row){
    return JSON.stringify([Number(row.round_number), row.consensus_proof]);
}

function priceGroups(rows){
    const groups = new Map();
    for(const row of (rows || [])){
        const key = priceGroupKey(row);
        if(!groups.has(key)) groups.set(key, []);
        groups.get(key).push(row);
    }
    return groups.values();
}

function sameSignedPriceFields(first, row){
    const keys = ['round_number', 'reference_block', 'block_timestamp',
        'admit_block_btc', 'admit_block_ltc', 'admit_block_doge'];
    return keys.every(key => String(first[key]) === String(row[key]));
}

// A proofed row this hub does not hold must be a plain finalized round row: the PRICE v0
// signature leaves status and consensus_round uncovered, and every writer stores a
// signed round as finalized at consensus round 1. Skipped and disputed need a held twin.
// The signature also leaves reference_chain, source_chain, source_action_index,
// batch_block_time and validator_count uncovered, and honest hubs store differing shapes
// for them. Held and unheld rows therefore use the same rule for the three chain-shape
// columns; reference_chain must still name a supported chain.
function unheldProofedPriceRefusal(row, serialized){
    const shape = reserializeRefusal(row, serialized);
    if(shape) return shape;
    if(String(row.status) !== 'finalized')
        return 'is ' + row.status + ' with no byte-identical held row';
    if(Number(row.consensus_round) !== 1)
        return 'has consensus_round ' + row.consensus_round + ' with no held row';
    return null;
}

function archivedPriceRowsAgree(pub, group, held, signatureProofed){
    let unheld = 0;
    let adopt = false;
    for(const row of group){
        if(signatureProofed && !SOURCE_CHAINS.has(row.reference_chain)){
            logger.warn('StateAnchorPublisher: archive price ' + row.round_number + '/' +
                        row.coin_pair + ' has unknown reference_chain ' + row.reference_chain +
                        '; NOT signing');
            return null;
        }
        const local = findHeldPriceRow(held, row, signatureProofed);
        const serialized = local && pub.serializePriceSnapshot(local);
        const adoption = signatureProofed && local && pushedAdoptionCandidate(pub, local, row);
        if(local && !adoption && !samePriceRow(serialized, row, signatureProofed)){
            logger.warn('StateAnchorPublisher: archive price ' + row.round_number + '/' +
                        row.coin_pair + ' differs from our row; NOT signing');
            return null;
        }
        if(adoption) adopt = true;
        if(!local && !pub.isSignatureProofedPrice(row)){
            logger.warn('StateAnchorPublisher: archive price ' + row.round_number + '/' +
                        row.coin_pair + ' has no verifiable proof or held row; NOT signing');
            return null;
        }
        const refusal = local ? null :
            unheldProofedPriceRefusal(row, pub.serializePriceSnapshot(row));
        if(refusal){
            logger.warn('StateAnchorPublisher: archive price ' + row.round_number + '/' +
                        row.coin_pair + ' ' + refusal + '; NOT signing');
            return null;
        }
        if(!local) unheld++;
    }
    return { unheld, adopt };
}

async function adoptSignedPriceGroup(pub, group){
    const first = group[0];
    const admit = {
        admit_block_btc: first.admit_block_btc,
        admit_block_ltc: first.admit_block_ltc,
        admit_block_doge: first.admit_block_doge
    };
    await pub.db.setFinalizedPriceSnapshotRound(
        Number(first.round_number),
        group.map(row => ({ coinPair: row.coin_pair, price: row.price })),
        Number(first.reference_block), Number(first.block_timestamp),
        Number(first.validator_count), first.consensus_proof, admit);
    logger.info('StateAnchorPublisher: adopted quorum-signed price round ' +
                first.round_number + ' in place of pushed rows');
}

function checkpointInteger(value){
    return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

// Mirrors validateTombstone in xchain-indexer/bin/recovery/checkpoint_price.js.
function priceTombstoneRefusal(row){
    if(!row || typeof row !== 'object' || Array.isArray(row)) return 'has malformed shape';
    if(!checkpointInteger(row.round_number)) return 'has malformed round_number';
    if(typeof row.coin_pair !== 'string' || row.coin_pair.length === 0)
        return 'has malformed coin_pair';
    return null;
}

// Every honest tombstone names a row an earlier archive carried, and every price row was
// written inside its writer's round band, so a round past ours cannot be honest.
// Read from this hub's own wall clock, like the ingest and PROPOSE fences; a hub with no
// oracle schedule has no opinion.
function tombstoneRoundRefusal(pub, row){
    const oracle = pub.hub && pub.hub.oracle;
    if(!oracle) return null;
    const band = roundBandLib.roundBand({
        epochStartMs: oracle.epochStart, roundIntervalMs: oracle.roundInterval
    });
    if(!roundBandLib.isRoundImplausible(row.round_number, band)) return null;
    return 'is past the round schedule: ' + roundBandLib.describeImplausibleRound(row.round_number, band);
}

// Mirrors the recovery contract in xchain-indexer/bin/recovery/checkpoint_price.js.
function checkpointRecoveryRefusal(row, archiveNetwork){
    if(!row || typeof row !== 'object' || Array.isArray(row)) return 'has malformed shape';
    if(typeof row.chain !== 'string' || row.chain.length === 0 ||
       typeof row.network !== 'string' || row.network.length === 0)
        return 'has malformed chain or network';
    if(archiveNetwork && row.network !== archiveNetwork) return 'has malformed chain or network';
    for(const key of ['id', 'block_index', 'checkpoint_seq', 'snapshot_block'])
        if(!checkpointInteger(row[key])) return 'has malformed integer fields';
    for(const key of ['block_hash', 'ledger_hash', 'actions_hash', 'contract_hash'])
        if(!HEX64.test(String(row[key] || ''))) return 'has malformed ' + key;
    const supersedesFrom = row.supersedes_from == null ? null : row.supersedes_from;
    const rulesDigest = row.rules_digest == null ? null : row.rules_digest;
    const plain = supersedesFrom === null && rulesDigest === null;
    const superseding = checkpointInteger(supersedesFrom) &&
        typeof rulesDigest === 'string' && HEX64.test(rulesDigest);
    if(!plain && !superseding) return 'has malformed supersede fields';
    const rootless = row.state_root === null && row.state_root_version === null &&
        row.block_merkle_root === null && row.block_merkle_version === null;
    const rooted = HEX64.test(String(row.state_root || '')) &&
        checkpointInteger(row.state_root_version) &&
        HEX64.test(String(row.block_merkle_root || '')) &&
        checkpointInteger(row.block_merkle_version);
    if(!rootless && !rooted) return 'has malformed commitment roots';
    return archivedSignaturesRefusal(row);
}

module.exports = {

    async verifyArchivedStateCheckpoint(row, archive){
        const recoveryShape = checkpointRecoveryRefusal(row, resolveQuorumNetwork(archive, this.network));
        if(recoveryShape){
            logger.warn('StateAnchorPublisher: archive checkpoint ' + (row && row.chain) + '/' +
                        (row && row.network) + '/' + (row && row.checkpoint_seq) + ' ' + recoveryShape +
                        '; NOT signing');
            return false;
        }
        const held = await this.db.getStateCheckpointByChainAndNetworkAndCheckpointSeq(
            row.chain, row.network, Number(row.checkpoint_seq));
        if(held && held.length){
            const local = this.serializeStateCheckpoint(held[0]);
            // Below the gate roots are unsigned, so honest hubs may hold different values.
            const matches = checkpointForms.isCheckpointCommitmentActive(row)
                ? sameRow(local, row)
                : sameRowExcept(local, row, ['id'].concat(UNSIGNED_BELOW_GATE_ROOT_KEYS));
            if(!matches){
                logger.warn('StateAnchorPublisher: archive checkpoint ' + row.chain + '/' +
                            row.network + '/' + row.checkpoint_seq +
                            ' differs from our row; NOT signing');
                return false;
            }
        } else {
            const shape = reserializeRefusal(row, this.serializeStateCheckpoint(row)) ||
                await unheldHeightRefusal(this, row, archive);
            if(shape){
                this._archiveVerificationQuarantinable = false;
                logger.warn('StateAnchorPublisher: archive checkpoint ' + row.chain + '/' +
                            row.network + '/' + row.checkpoint_seq + ' ' + shape + '; NOT signing');
                return false;
            }
            // Root fields below their flag day are unsigned and rest on co-signers.
            logUnheld('checkpoint ' + row.chain + '/' + row.network + '/' + row.checkpoint_seq,
                      'signature quorum');
        }
        const network = resolveQuorumNetwork(row, this.network);
        const block = Number(row.snapshot_block);
        const set = await this.resolveCapabilitySet('oracle_publish', block, network);
        const weighted = swq.isStakeWeightedQuorumActive(block, network);
        let canonical;
        try {
            canonical = this.stateCheckpointCanonical(row);
        } catch(err) {
            logger.warn('StateAnchorPublisher: archive checkpoint ' + row.chain + '/' +
                        row.network + '/' + row.checkpoint_seq + ' cannot be canonicalized: ' +
                        err.message + '; NOT signing');
            return false;
        }
        if(!this.quorumVerified(canonical,
                                this.parseSigs(row.validator_signatures), set, weighted)){
            logger.warn('StateAnchorPublisher: archive checkpoint ' + row.chain + '/' +
                        row.network + '/' + row.checkpoint_seq +
                        ' fails signature quorum at block ' + row.snapshot_block);
            return false;
        }
        return true;
    },

    async verifyArchivedPriceSnapshots(rows, archive){
        // A follower the price batch pushes never reached holds 0 where the leader stamped;
        // back-fill those clocks from the indexer first, then compare strictly as before.
        await this.backfillPriceBatchLandings(rows);
        for(const group of priceGroups(rows)){
            if(!(await this.verifyArchivedPriceGroup(group, archive))) return false;
        }
        return true;
    },

    async verifyArchivedPriceGroup(group, archive){
        // Shape first: a held row's id, proof and count are outside the compare below
        for(const row of group){
            const shape = priceRecoveryRefusal(row);
            if(shape){
                logger.warn('StateAnchorPublisher: archive price ' + (row && row.round_number) + '/' +
                            (row && row.coin_pair) + ' ' + shape + '; NOT signing');
                return false;
            }
        }
        const first = group[0];
        if(!Number.isFinite(Number(first.round_number)) ||
           group.some(row => !sameSignedPriceFields(first, row))){
            logger.warn('StateAnchorPublisher: archive price group has inconsistent signed fields; NOT signing');
            return false;
        }
        const held = await this.db.findPriceSnapshotsForRound(Number(first.round_number));
        const signatureProofed = this.isSignatureProofedPrice(first);
        const agreement = archivedPriceRowsAgree(this, group, held, signatureProofed);
        if(agreement === null) return false;
        if(agreement.unheld) logUnheld('price round ' + first.round_number + ' (' +
                             agreement.unheld + ' pairs)',
                             'signature quorum');
        if(!signatureProofed) return true;
        const block = Number(first.reference_block);
        const network = resolveQuorumNetwork(archive, this.network);
        const set = await this.resolveCapabilitySet('price', block, network);
        const weighted = swq.isStakeWeightedQuorumActive(block, network);
        const sigs = this.parseSigs(first.consensus_proof);
        if(!this.quorumVerified(this.priceSnapshotCanonical(group, network), sigs, set, weighted)){
            logger.warn('StateAnchorPublisher: archive price round ' + first.round_number +
                        ' fails signature quorum at block ' + first.reference_block);
            return false;
        }
        if(agreement.adopt) await adoptSignedPriceGroup(this, group);
        return true;
    },

    // A tombstone carries no signature, so it cannot be proven when our lookup is empty.
    // Refuse one past this hub's round schedule, or one that conflicts with this archive's
    // price rows or with a live local row.
    async verifyArchivedPriceTombstone(row, archive){
        let refusal = priceTombstoneRefusal(row);
        if(!refusal && JSON.stringify(row) !== JSON.stringify(this.serializePriceTombstone(row)))
            refusal = 'does not re-serialize unchanged';
        if(!refusal) refusal = tombstoneRoundRefusal(this, row);
        if(refusal){
            logger.warn('StateAnchorPublisher: archive price tombstone ' +
                        (row && row.round_number) + '/' + (row && row.coin_pair) + ' ' +
                        refusal + '; NOT signing');
            return false;
        }
        const archived = archive && archive.price_snapshots || [];
        const key = priceKeyFold(row);
        if(archived.some(price => priceKeyFold(price) === key)){
            logger.warn('StateAnchorPublisher: archive price tombstone ' + row.round_number + '/' +
                        row.coin_pair + ' conflicts with a price row in the same archive; NOT signing');
            return false;
        }
        const held = await this.db.findPriceSnapshotsForRound(Number(row.round_number));
        if(hasHeldLivePriceRow(held, row)){
            logger.warn('StateAnchorPublisher: archive price tombstone ' + row.round_number + '/' +
                        row.coin_pair + ' conflicts with our live row; NOT signing');
            return false;
        }
        logger.info('StateAnchorPublisher: archive price tombstone ' + row.round_number + '/' +
                    row.coin_pair + ' has no live row here; accepting on local absence alone');
        return true;
    }

};
