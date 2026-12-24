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
 * ANCHOR publisher - FINALIZED back-fill identity
 *
 * Wrapper identities a FINALIZED back-fill verifies against; reward paths keep first-seen.
 *
 ********************************************************************/

'use strict';

// Treat these verdicts as "txid not anchored here", so another identity may still hold it.
const BACKFILL_IDENTITY_MISSES = new Set(['absent', 'absent:other-anchor', 'absent-local']);

// Rank a wrapper the way latestArchiveWrapperRows orders them: BTC first, then seq, snapshot, height.
function wrapperRank(cp){
    return [cp.chain === 'BTC' ? 1 : 0, Number(cp.checkpoint_seq),
            Number(cp.snapshot_block) || 0, Number(cp.block_index)];
}

function newerWrapper(key, held){
    if(!held) return true;
    for(let i = 0; i < key.rank.length; i++)
        if(key.rank[i] !== held.rank[i]) return key.rank[i] > held.rank[i];
    return true;
}

function sameKey(a, b){
    return !!a && !!b && a.cp.chain === b.cp.chain && a.cp.network === b.cp.network &&
        a.cp.block_index === b.cp.block_index && a.cp.checkpoint_seq === b.cp.checkpoint_seq &&
        a.batch_crc32 === b.batch_crc32 && a.match_count === b.match_count;
}

module.exports = {

    // Keep each proposer's signed v1 key on its newest wrapper, recorded beside the v1 key.
    // A retry wraps the latest checkpoint, so a delayed older SIGN_REQ never replaces it.
    recordObservedBackfillArchiveKey(batchSeq, pubkey, signed){
        if(!Number.isFinite(batchSeq) || !pubkey || !signed || !signed.cp) return;
        if(!/^[0-9a-f]{8}$/.test(String(signed.batchCrc32 || '').toLowerCase())) return;
        if(!this._observedBackfillArchiveKeys) this._observedBackfillArchiveKeys = new Map();
        let byProposer = this._observedBackfillArchiveKeys.get(batchSeq);
        if(!byProposer){
            byProposer = new Map();
            this._observedBackfillArchiveKeys.set(batchSeq, byProposer);
        }
        const key = {
            cp: {
                chain: String(signed.cp.chain), network: String(signed.cp.network),
                block_index: Number(signed.cp.block_index),
                checkpoint_seq: Number(signed.cp.checkpoint_seq)
            },
            batch_crc32: String(signed.batchCrc32).toLowerCase(),
            match_count: Number(signed.matchCount), total_chunks: Number(signed.totalChunks),
            rank: wrapperRank(signed.cp)
        };
        const proposer = String(pubkey).toLowerCase();
        if(newerWrapper(key, byProposer.get(proposer))) byProposer.set(proposer, key);
    },

    observedBackfillArchiveKey(batchSeq, pubkey){
        if(!this._observedBackfillArchiveKeys) return null;
        const byProposer = this._observedBackfillArchiveKeys.get(Number(batchSeq));
        return byProposer && byProposer.get(String(pubkey || '').toLowerCase()) || null;
    },

    // Try the proposer's newest signed wrapper, then its latest-arrived one, then the batch
    // identity, so a retry or failover on another wrapper verifies wherever its txid landed.
    async verifyFinalizedArchiveBackfill(d, sender){
        // Form 2 may share a wrapper identity with a legacy v1 head. Settlement is
        // authorized only by the on-chain row root, never by that wrapper alone.
        if(Number(d && d.form) === 2){
            const root = this.observedRootArchiveKey &&
                this.observedRootArchiveKey(Number(d.batch_seq), sender);
            return root ? this.verifyRootArchiveOnChain(d, root) : 'rejected:unbound-root';
        }
        const newest = this.observedBackfillArchiveKey(Number(d.batch_seq), sender);
        const latest = this.observedV1ArchiveKey(Number(d.batch_seq), sender);
        const keys = sameKey(newest, latest) ? [newest] : [newest, latest];
        for(const key of keys.filter(Boolean)){
            const verdict = await this.verifyFinalizedArchiveAgainstKey(d, sender, key);
            if(!BACKFILL_IDENTITY_MISSES.has(verdict)) return verdict;
        }
        return this.verifyFinalizedArchiveOnChain(d, sender);
    },

    async verifyFinalizedArchiveAgainstKey(d, sender, key){
        const legacy = await this.verifyArchiveIdentityOnChain(key.cp, String(d.txid), { version: 1 });
        if(legacy === 'verified'){
            if(!(await this.archiveIdentityContentBindingActive(key.cp))) return legacy;
            return this.verifyV1ArchiveHeadForKey(d, key);
        }
        if(legacy !== 'absent' && legacy !== 'absent:other-anchor') return legacy;
        return this.verifyFoldedArchiveOnChain(d, sender, key.cp, legacy);
    }

};
