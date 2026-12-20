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
 * XChain Hub - capability snapshot proofs for many snapshot blocks in one request.
 *
 * A mirror copying capability_snapshots from zero needs one proof per snapshot block
 * and capability. One request per proof spends one upstream budget slot each, which
 * caps a fresh copy at the budget's rate. This route proves up to MAX_PROOF_BLOCKS
 * blocks of one capability with one checkpoint read, one slot and one BTC indexer call
 * (getcapabilitystakeproofs), which proves each distinct stakes root once.
 *
 * Every item is what the single-block route would answer for that block: either the
 * checkpoint plus the BTC indexer's sub_roots and group index, or the same error name.
 * A BTC indexer without the method answers 501, so the client falls back to the
 * single-block route.
 *
 ********************************************************************/

'use strict';

const { snapshotCheckpointBlock } = require('../../../consensus/snapshot_checkpoint/canonical.js');
const { parseCapabilityProofBatchQuery } = require('./params.js');
const { upstreamRetryAfterMs } = require('./upstream_budget.js');
const { snapshotGet } = require('../snapshot_concurrency_gate.js');

const ROUTE = '/hub-db/snapshot/capability_snapshot_proofs';
const METHOD_NOT_FOUND = -32601;

// One BTC indexer call. Resolves { answer } (null for an unusable answer),
// { unsupported } for an indexer without the method, or { retryAfterMs } for a 429.
async function fetchProofs(ctx, params) {
    const { hub, axios } = ctx;
    const url = await hub.resolveIndexerUrl('BTC');
    if (!url) return { answer: null };
    const headers = typeof hub.btcIndexerHeaders === 'function'
        ? hub.btcIndexerHeaders()
        : { 'Content-Type': 'application/json' };
    let response;
    try {
        response = await axios.post(url, {
            jsonrpc: '2.0', method: 'getcapabilitystakeproofs', params, id: 1
        }, { headers, timeout: 15000 });
    } catch (error) {
        const retryAfterMs = upstreamRetryAfterMs(error);
        if (retryAfterMs === null) throw error;
        return { retryAfterMs };
    }
    const data = response && response.data;
    if (data && data.error && Number(data.error.code) === METHOD_NOT_FOUND) return { unsupported: true };
    const answer = data && data.result;
    if (!data || data.error || !answer || answer.error ||
        !Array.isArray(answer.groups) || !Array.isArray(answer.blocks)) return { answer: null };
    return { answer };
}

function publicCheckpoint(row) {
    return {
        chain: row.chain,
        network: row.network,
        block_index: row.block_index,
        block_hash: row.block_hash,
        state_root: row.state_root,
        state_root_version: row.state_root_version,
        validator_signatures: row.validator_signatures,
    };
}

// The item for one snapshot block whose checkpoint exists, from the BTC answer.
function provenItem(snapshotBlock, checkpoint, entry, groups) {
    if (entry && entry.error === 'DEFERRED') return { snapshot_block: snapshotBlock, error: 'DEFERRED' };
    if (!entry || entry.error || !Number.isSafeInteger(entry.group) ||
        !groups[entry.group] || typeof groups[entry.group] !== 'object')
        return { snapshot_block: snapshotBlock, error: 'PROOF_UNAVAILABLE' };
    return {
        snapshot_block: snapshotBlock,
        checkpoint: publicCheckpoint(checkpoint),
        block_index: entry.block_index,
        sub_roots: entry.sub_roots,
        group: entry.group,
    };
}

// Checkpoint heights for the requested blocks, with the rows found in one read.
async function readCheckpoints(hub, network, blocks) {
    const heightOf = new Map(blocks.map(block => [block, snapshotCheckpointBlock(block, network)]));
    const heights = [...new Set(heightOf.values())];
    const rows = await hub.db.listSnapshotCheckpointsAt('BTC', network, heights);
    const byHeight = new Map((rows || []).map(row => [Number(row.block_index), row]));
    return { heightOf, byHeight, provable: heights.filter(height => byHeight.has(height)) };
}

function rateLimited(res, retryAfterS) {
    res.set('Retry-After', String(Math.max(1, Math.ceil(retryAfterS))));
    return res.status(429).json({ error: 'PROOF_RATE_LIMITED' });
}

function sleep(ms) {
    return ms > 0 ? new Promise(resolve => setTimeout(resolve, ms)) : Promise.resolve();
}

// Mounts the route on the budget and miss log the single-block route already uses.
function mountCapabilitySnapshotProofBatch(app, ctx, { budget, missLog, capabilitiesFor }) {
    const { hub, HUB_NETWORK } = ctx;
    snapshotGet(app, ROUTE, async (req, res) => {
        const network = (hub && hub.network) || HUB_NETWORK;
        const parsed = parseCapabilityProofBatchQuery(req.query, capabilitiesFor(network));
        if (parsed.error) return res.status(400).json(parsed);
        try {
            const { heightOf, byHeight, provable } = await readCheckpoints(hub, network, parsed.snapshotBlocks);
            const missing = parsed.snapshotBlocks.find(block => !byHeight.has(heightOf.get(block)));
            if (missing !== undefined) missLog.report(hub.db, missing, heightOf.get(missing));

            let answer = { groups: [], blocks: [] };
            if (provable.length > 0) {
                const slot = budget.reserve();
                if (!slot.ok) return rateLimited(res, slot.retryAfterS);
                await sleep(slot.waitMs);
                const fetched = await fetchProofs(ctx, {
                    capability: parsed.capability, block_indexes: provable, pubkeys: parsed.pubkeys,
                });
                if (fetched.retryAfterMs !== undefined) {
                    budget.pauseFor(fetched.retryAfterMs);
                    return rateLimited(res, fetched.retryAfterMs / 1000);
                }
                if (fetched.unsupported) return res.status(501).json({ error: 'BATCH_PROOF_UNSUPPORTED' });
                if (fetched.answer === null) return res.status(503).json({ error: 'PROOF_UNAVAILABLE' });
                answer = fetched.answer;
            }

            const entries = new Map(answer.blocks.map(entry => [Number(entry && entry.block_index), entry]));
            const items = parsed.snapshotBlocks.map(block => {
                const checkpoint = byHeight.get(heightOf.get(block));
                if (!checkpoint) return { snapshot_block: block, error: 'SNAPSHOT_NOT_YET_CHECKPOINTED' };
                return provenItem(block, checkpoint, entries.get(heightOf.get(block)), answer.groups);
            });
            return res.status(200).json({
                capability: parsed.capability,
                chain: answer.chain, network: answer.network,
                groups: answer.groups, items,
            });
        } catch (error) {
            return res.status(503).json({ error: 'PROOF_UNAVAILABLE' });
        }
    });
}

module.exports = { ROUTE, mountCapabilitySnapshotProofBatch };
