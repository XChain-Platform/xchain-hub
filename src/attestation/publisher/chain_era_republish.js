/*********************************************************************
 *
 * Copyright © 2025–2026 Dankest, LLC
 * Based on XChain Platform by Dankest, LLC – https://dankest.llc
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
 * XChain Hub - Attestation Publisher: chain-era re-publish after a stranding reorg
 *
 * Decides when a chain-era ATTEST v7 this hub already published may go out again:
 * its txid vanished, or it is mined where it provably did not bind and the deadline
 * still leaves room for a new one. Installed on AttestationPublisher.prototype by
 * src/attestation/publisher.js.
 *
 ********************************************************************/

'use strict';

const axios    = require('axios');
const nodeUtil = require('node:util');
const { CHAIN_ERA_REPUBLISH_MAX } = require('./constants.js');
const { getLogger } = require('../../observability');
const logger = getLogger();

// The tracker tip a get_tx_block answer was served at, or null when it carries none.
function trackerTipOf(block){
    const sync = block && block.sync;
    if(!sync) return null;
    const tip = Number(sync.committed_height != null ? sync.committed_height : sync.tracker_height);
    return Number.isSafeInteger(tip) ? tip : null;
}

module.exports = {

    // Why the marked v7 provably did not bind, or null to hold. The proof (XC finding
    // V7R2-ZEROCONF-STRANDED-V7): the indexer still lists the request as pending after
    // committing the v7's own block (same hash as the tracker's) and one block on top of
    // the request's block, and a new v7 can still be mined at or before deadline_block.
    async chainEraUnboundProof(rid, txid, pendingIds){
        const row = pendingIds && pendingIds.requestRows ? pendingIds.requestRows.get(rid) : null;
        if(!row || ![row.block, row.deadline, row.latest].every(Number.isSafeInteger)) return null;
        if(!this.encoder || typeof this.encoder.getTxBlock !== 'function') return null;
        let block;
        try {
            block = await this.encoder.getTxBlock(txid);
        } catch(e){
            logger.warn('AttestationPublisher: chain-era block lookup failed for ' + rid.substring(0,16) +
                        '...; retaining queued response: ' + (e && e.message ? e.message : e));
            return null;
        }
        const height = block ? Number(block.block_height) : NaN;
        if(!Number.isSafeInteger(height) || typeof block.block_hash !== 'string') return null;
        // A v7 mined after its request's block left the request pending on its merits,
        // and a byte-identical wire would be refused again.
        if(height > row.block) return null;
        // One block on top of the request's block, so a one-block race there cannot
        // reorder the two and bind the first v7 after all.
        if(row.latest < row.block + 1) return null;
        const tip = Math.max(row.latest, trackerTipOf(block) || 0);
        if(tip + 1 > row.deadline) return null;
        if(!await this.indexerHoldsBlock(height, block.block_hash)) return null;
        return 'mined at block ' + height + ', at or before its request block ' + row.block +
               ', and the request is still pending at indexer tip ' + row.latest;
    },

    // True only when the BTC indexer's committed block at `height` has `hash`, so the
    // tracker's placement of the v7 and the indexer's pending view describe one chain.
    async indexerHoldsBlock(height, hash){
        const url = await this.resolveBtcIndexerUrl();
        if(!url) return false;
        try {
            const res = await axios.post(url, {
                jsonrpc: '2.0', id: Date.now(), method: 'getblockhashes', params: { block_index: height }
            }, { headers: this.hub.btcIndexerHeaders(), timeout: 5000 });
            const result = res && res.data && res.data.result;
            if(!result || result.error || Number(result.block_index) !== height) return false;
            return typeof result.block_hash === 'string' &&
                   result.block_hash.toLowerCase() === String(hash).toLowerCase();
        } catch(e){
            logger.warn(nodeUtil.format('AttestationPublisher: block-hash read at', height, 'failed:', e && e.message ? e.message : e));
            return false;
        }
    },

    // Admit one re-publish of the v7 marked as `txid`, or refuse it: never twice from the
    // same marked txid (a failed marker write leaves it in place) and at most
    // CHAIN_ERA_REPUBLISH_MAX times per request in this process.
    admitChainEraRepublish(rid, txid, why){
        const state = this.chainEraRepublishState(rid);
        if(state.from.has(txid) || state.count >= CHAIN_ERA_REPUBLISH_MAX){
            logger.error('AttestationPublisher: chain-era response ' + rid.substring(0,16) + '... (' + why +
                         ') already re-published ' + state.count + ' time(s)' + (state.from.has(txid) ? ' from this txid' : '') +
                         '; holding (the deadline sweep is the backstop)');
            return false;
        }
        logger.warn('AttestationPublisher: chain-era response ' + rid.substring(0,16) + '... is pending but its published v7 ' +
                    txid.substring(0,16) + '... is ' + why + '; re-publishing');
        state.armed = txid;
        return true;
    },

    // Count an admitted re-publish whose broadcast went out, or may have.
    noteChainEraRepublishSent(rid){
        const state = this.chainEraRepublishes && this.chainEraRepublishes.get(rid);
        if(!state || state.armed === null) return;
        state.from.add(state.armed);
        state.count++;
        state.armed = null;
    },

    // Disarm admissions a pass never sent, and forget requests the queue no longer holds.
    settleChainEraRepublishes(dropSet){
        if(!this.chainEraRepublishes) return;
        for(const [rid, state] of this.chainEraRepublishes){
            state.armed = null;
            if(dropSet.has(rid)) this.chainEraRepublishes.delete(rid);
        }
    },

    chainEraRepublishState(rid){
        if(!this.chainEraRepublishes) this.chainEraRepublishes = new Map();
        let state = this.chainEraRepublishes.get(rid);
        if(!state){
            state = { count: 0, from: new Set(), armed: null };
            this.chainEraRepublishes.set(rid, state);
        }
        return state;
    }
};
