/*********************************************************************
 * Copyright © 2025-2026 Dankest, LLC
 * SPDX-License-Identifier: AGPL-3.0-or-later
 * XChain Hub - root archive finalized announcement
 ********************************************************************/

'use strict';

module.exports = {
    rootFinalizedAnnouncement(round, txid){
        const checkpoint = {
            chain: String(round.cp.chain), network: String(round.cp.network),
            block_index: Number(round.cp.block_index),
            checkpoint_seq: Number(round.cp.checkpoint_seq),
            snapshot_block: Number(round.cp.snapshot_block)
        };
        const announced = {
            form: 2, network: checkpoint.network, batch_seq: Number(round.batchSeq), txid,
            row_root: String(round.rowRoot).toLowerCase(), row_count: Number(round.rowCount),
            match_count: Number(round.matchCount), checkpoint,
            matches: [], calls: [], rewards: [], bridges: [], policies: [], lists: [],
            checkpoints: [], prices: [], tombstones: [],
            snapshot_block: checkpoint.snapshot_block,
            sig_pubkey: this.identity.getPubkeyHex().toLowerCase()
        };
        announced.sig = this.identity.sign(this.finalizedRootCanonical(
            announced.batch_seq, txid, announced.row_root, announced.row_count,
            announced.match_count, checkpoint));
        return announced;
    }
};

