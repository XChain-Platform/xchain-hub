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
 * State checkpoint engine - canonical forms
 *
 * The checkpoint signing string and the pure predicates over a checkpoint record.
 * StateCheckpointEngine carries them as its statics, and the part modules call them
 * here, so no part has to require the class file back.
 *
 ********************************************************************/

'use strict';

const eq   = require('../../consensus/equivocation_header.js');
const { hasSupersedeFields, supersedeSuffix } = require('./supersede_suffix.js');
// The checkpoint-commitment flag day is a registry row read by literal key (W5),
// on the checkpoint's BTC-anchored snapshot block.
const gateRegistry = require('../../consensus/gate_registry');
const CHECKPOINT_COMMITMENT_KEY = 'checkpoint_commitment_activation.CHECKPOINT_COMMITMENT_ACTIVATION';
const CHECKPOINT_SUPERSEDE_KEY = 'checkpoint_supersede_activation.CHECKPOINT_SUPERSEDE_ACTIVATION';

const forms = {

    // RAW (ungated) v0 checkpoint canonical: the bare pipe-join. The v1 archive
    // (StateAnchorPublisher.archiveCanonical) nests THIS, not the gated form, so the
    // EQUIV header is applied exactly once around the whole archive content.
    rawCanonicalCheckpoint(cp){
        // The bare v0 checkpoint canonical, WITHOUT the SPV roots: the v1 archive
        // (archiveCanonical) nests THIS and must stay byte-identical to its pre-SPV
        // shape, so the root-append lives in canonicalCheckpoint (checkpoint family
        // only), never here.
        return ['XCHECKPOINT', cp.chain, cp.network, String(cp.block_index), cp.block_hash,
                cp.ledger_hash, cp.actions_hash, cp.contract_hash,
                String(cp.checkpoint_seq), String(cp.snapshot_block)].join('|');
    },

    checkpointRoundId(cp){
        return cp.chain + '|' + cp.network + '|' + cp.block_index + '|' + cp.checkpoint_seq;
    },

    archiveRoundId(cp, batchSeq){
        return forms.checkpointRoundId(cp) + '|' + batchSeq;
    },

    // Is CHECKPOINT_COMMITMENT active at this checkpoint's own network and snapshot_block?
    // The one reader of the flag-day key, shared by the suffix, the rootless guard and
    // the ANCHOR bundle selector's floor.
    isCheckpointCommitmentActive(cp){
        return gateRegistry.activeAt(CHECKPOINT_COMMITMENT_KEY, cp.network, null, cp.snapshot_block, null);
    },

    // The lowest snapshot_block at which isCheckpointCommitmentActive holds on `network`,
    // or null when it holds at no height (UNPINNED, an unknown network). A height gate is
    // active at every block at or above its threshold, so this bounds the gate in SQL.
    checkpointCommitmentFloor(network){
        if(typeof network !== 'string') return null;
        const table = gateRegistry.get(CHECKPOINT_COMMITMENT_KEY);
        const threshold = Object.prototype.hasOwnProperty.call(table, network) ? table[network] : undefined;
        if(typeof threshold !== 'number' || !Number.isFinite(threshold)) return null;
        return Math.max(0, Math.ceil(threshold));
    },

    // The SPV Phase 2 (spec §6.1) root suffix appended to the checkpoint-family
    // canonical at/above the CHECKPOINT_COMMITMENT flag-day. This is the hub's only
    // copy and no other repo imports it: the SDK and sync checkpoint.js, the explorer's
    // proofs.js and the indexer's bin/recovery.js re-type the same gate and join inline,
    // and the indexer's ANCHOR FORMAT 0 parse and bridge checkpoint_source.js append the
    // suffix ungated by design. Keep checkpoint_canonical.json aligned with every edit.
    checkpointRootSuffix(cp){
        if(!forms.isCheckpointCommitmentActive(cp)) return '';
        // Append only when the roots are actually present. Post-flag-day the engine
        // refuses to sign a checkpoint that lacks them (runRound throws), so for every
        // REAL post-flag-day checkpoint this is always true and the suffix is byte-
        // deterministic; the guard only keeps legacy/pre-Phase-1 rows (null roots) on
        // their original rootless canonical, so old signatures still verify.
        if(cp.state_root == null || cp.block_merkle_root == null ||
           cp.state_root_version == null || cp.block_merkle_version == null) return '';
        return '|' + [String(cp.state_root).toLowerCase(), String(cp.state_root_version),
                      String(cp.block_merkle_root).toLowerCase(), String(cp.block_merkle_version)].join('|');
    },

    isCheckpointSupersedeActive(cp){
        return gateRegistry.activeAt(CHECKPOINT_SUPERSEDE_KEY, cp.network, 'BTC', cp.snapshot_block, null);
    },

    checkpointSupersedeSuffix(cp){
        if(!forms.isCheckpointSupersedeActive(cp)){
            if(hasSupersedeFields(cp))
                throw new Error('checkpoint supersession fields are not active for snapshot_block ' + cp.snapshot_block);
            return '';
        }
        return supersedeSuffix(cp);
    },

    // Byte-identical to the indexer ANCHOR verifier + SDK CheckpointVerifier. At/above
    // the EQUIV flag-day (gated on the BTC snapshot_block + network) the v0 canonical is
    // wrapped in the uniform signed header (TAG=XCHECKPOINT, ROUND_ID=v0 round id,
    // VIEW=0: checkpoints have no view change); below it, the bare raw bytes (regression-safe).
    canonicalCheckpoint(cp){
        // Checkpoint family (v0/v3): the bare canonical PLUS the SPV root suffix
        // (post-flag-day), appended to the RAW string BEFORE the EQUIV wrap. The v1
        // archive uses archiveCanonical (rootless) instead, so archives are untouched.
        let raw = forms.rawCanonicalCheckpoint(cp) + forms.checkpointRootSuffix(cp) +
                  forms.checkpointSupersedeSuffix(cp);
        if(eq.isEquivHeaderActive(cp.snapshot_block, cp.network))
            return eq.buildEquivCanonical(eq.ENGINE_TAGS.CHECKPOINT,
                forms.checkpointRoundId(cp), 0, raw);
        return raw;
    },

    // The checkpoint_seq is derived purely from the round's BTC snapshot_block.
    // snapshot_block is the single consensus field every hub already agrees on, and
    // cadence leader election (rank == btcBlock % N over each hub's OWN BTC tip) makes
    // at most one honest leader per BTC block; so tying seq to snapshot_block guarantees
    // two honest leaders cannot mint divergent payloads under one seq (a shared seq
    // implies a shared snapshot_block implies a shared tip implies one payload). It is
    // monotonic across cadences (snapshot_block only moves forward, at least intervalBlocks
    // past the last round's, since tick latches the tip it fired at), so the
    // readers' MAX(checkpoint_seq) supersession and the co-sign replay guard still hold,
    // and it strictly exceeds any legacy COALESCE(MAX)+1 dense seq (a count of prior
    // checkpoints <= snapshot_block/interval), so a mid-upgrade hub never stalls.
    // Every hub (leader, follower, finalizer) computes the identical value with no DB read.
    deriveCheckpointSeq(snapshotBlock){
        return Number(snapshotBlock);
    },

    cadenceSlot(validators, snapshotBlock){
        const pubkeys = [...new Set(validators.map(v => String(v.pubkey).toLowerCase()))].sort();
        return { pubkeys, slot: snapshotBlock % pubkeys.length };
    },

    // True when checkpoint-commitment is active for this checkpoint's
    // snapshot_block/network but the light-client roots are missing.
    //
    // The propose path always refused to SIGN such a checkpoint, but that was the only
    // place the rule lived, and it is the one path an attacker does not control. The
    // canonical hides the gap: _rootSuffix() contributes the EMPTY STRING when the
    // roots are null, so a rootless proposal and a rootless self-derivation produce
    // BYTE-IDENTICAL canonicals. A follower's "does the proposer's canonical match
    // mine?" check therefore passes, and it co-signs a post-flag-day checkpoint
    // carrying no roots at all. Quorum then forms and every hub persists it, so the
    // light-client commitment the flag-day exists to guarantee is silently absent from
    // the checkpoint chain, and an SPV client has nothing to verify against.
    //
    // One predicate, three call sites (propose, co-sign, persist), so the rule cannot
    // be enforced on one path and quietly skipped on the others again.
    isRootless(cp){
        if(!cp) return false;
        if(!forms.isCheckpointCommitmentActive(cp)) return false;
        return (!cp.state_root || !cp.block_merkle_root ||
                cp.state_root_version == null || cp.block_merkle_version == null);
    },

    // Does a seated row name a DIFFERENT payload than `cp`? Identity is block_index plus
    // the four chained hashes and the supersession marker. The light-client roots are
    // derived from that same block and are deliberately left out, so a NULL/'' normalization
    // difference can never read a re-delivery as an equivocation. Hashes and rules digests
    // compare case-insensitively (the driver's serialization need not match ours).
    checkpointRowDiffers(row, cp){
        // Not comparable is not a conflict. Every identity column is NOT NULL in
        // state_checkpoints, so a row missing one did not come from the table and reading
        // its absence as an equivocation would refuse a legitimate checkpoint.
        if(!row || row.block_index == null || row.block_hash == null) return false;
        let hx = (a, b) => String(a == null ? '' : a).toLowerCase() !== String(b == null ? '' : b).toLowerCase();
        const fromDiffers = (row.supersedes_from == null) !== (cp.supersedes_from == null) ||
                            (row.supersedes_from != null &&
                             Number(row.supersedes_from) !== Number(cp.supersedes_from));
        return Number(row.block_index) !== Number(cp.block_index) ||
               hx(row.block_hash,    cp.block_hash)    ||
               hx(row.ledger_hash,   cp.ledger_hash)   ||
               hx(row.actions_hash,  cp.actions_hash)  ||
               hx(row.contract_hash, cp.contract_hash) ||
               fromDiffers || hx(row.rules_digest, cp.rules_digest);
    }

};

module.exports = forms;
