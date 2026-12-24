/*********************************************************************
 *
 * Copyright © 2025-2026 Dankest, LLC
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * ANCHOR publisher - deterministic archive row quarantine
 *
 ********************************************************************/

'use strict';

const crypto = require('crypto');
const canonicalForms = require('../canonical_forms.js');
const ark = require('../../anchor_reward_key.js');
const { getLogger } = require('../../../observability');
const logger = getLogger();

const REVERIFY_MS = 6 * 60 * 60 * 1000;
const DEFAULT_FRAME_LIMIT = 1024 * 1024;
const ROOT_FRAME_LIMIT = 256 * 1024;
const FRAME_ALLOWANCE = 2048;

function refusalFrameLimit(ctx, type){
    const configured = ctx && ctx.peerManager && ctx.peerManager.config &&
        parseInt(ctx.peerManager.config.P2P_MAX_PAYLOAD, 10);
    const transport = Number.isSafeInteger(configured) && configured > 0
        ? configured : DEFAULT_FRAME_LIMIT;
    return Math.min(transport, type === 'XANCROOT_SIGN' ? ROOT_FRAME_LIMIT : DEFAULT_FRAME_LIMIT);
}

function refusalPageBytes(row){
    return Buffer.byteLength(JSON.stringify(row), 'utf8') + 1;
}

function archiveRowKey(kind, row){
    row = row || {};
    const keys = {
        matches: [row.match_id],
        calls: [row.call_id, row.phase],
        rewards: [row.reward_type, row.round_number, row.validator_pubkey,
            ark.rewardRoundQualifier(row.reward_type, row.block_index)],
        bridge_transfers: [row.transfer_id],
        policy_snapshots: [row.snapshot_id],
        list_snapshots: [row.snapshot_id],
        state_checkpoints: [row.chain, row.network, row.checkpoint_seq],
        price_snapshots: [row.round_number, row.coin_pair],
        price_tombstones: [row.round_number, row.coin_pair]
    };
    // A refusal names its kind, so an inherited name must read as unknown.
    const parts = Object.hasOwn(keys, kind) ? keys[kind] : null;
    if(!parts || parts.some(value => value === undefined || value === null || value === '')) return null;
    return parts.map(String).join(':');
}

function archiveRowHash(row){
    return crypto.createHash('sha256').update(JSON.stringify(row)).digest('hex');
}

function normalizedRefusedRows(rows){
    const unique = new Map();
    for(const row of (rows || [])){
        if(!row || !row.kind || !row.key || !row.reason) continue;
        const normalized = { kind: String(row.kind), key: String(row.key), reason: String(row.reason) };
        unique.set(normalized.kind + '\0' + normalized.key, normalized);
    }
    return Array.from(unique.values()).sort((a, b) =>
        (a.kind + '\0' + a.key).localeCompare(b.kind + '\0' + b.key));
}

module.exports = {
    archiveRowKey,
    archiveRowHash,
    normalizedRefusedRows,

    // A deterministic verifier can reject thousands of rows at once. Each page is
    // independently signed, so the leader can apply it immediately and no consensus
    // frame relies on the transport guard refusing an oversized all-rows reply.
    broadcastPagedArchiveRowRefusal(type, batchSeq, refused, rowRoot){
        if(!this.peerManager || !this.identity) return 0;
        const rows = normalizedRefusedRows(refused);
        const pubkey = this.identity.getPubkeyHex().toLowerCase();
        let sent = 0;
        let page = [];
        const build = values => {
            const data = {
                batch_seq: Number(batchSeq), sig_pubkey: pubkey, sig: '',
                refused_rows: values,
                refusal_sig: this.identity.sign(this.archiveRowRefusalCanonical(
                    Number(batchSeq), values, rowRoot))
            };
            if(rowRoot) data.row_root = String(rowRoot);
            return data;
        };
        const emptyBytes = Buffer.byteLength(JSON.stringify({
            batch_seq: Number(batchSeq), sig_pubkey: pubkey, sig: '', refused_rows: [],
            refusal_sig: 'f'.repeat(128), ...(rowRoot ? { row_root: String(rowRoot) } : {})
        }), 'utf8');
        const pageBudget = refusalFrameLimit(this, type) - FRAME_ALLOWANCE;
        let pageBytes = emptyBytes;
        const flush = () => {
            if(page.length === 0) return;
            this.peerManager.broadcast(type, build(page));
            sent++;
            page = [];
            pageBytes = emptyBytes;
        };
        for(const row of rows){
            const bytes = refusalPageBytes(row);
            if(page.length && pageBytes + bytes > pageBudget) flush();
            if(pageBytes + bytes > pageBudget) continue;
            page.push(row);
            pageBytes += bytes;
        }
        flush();
        return sent;
    },

    // A refusal of a root-form round also names the row root, so it cannot be replayed
    // against another leader's batch that reuses the same sequence number.
    archiveRowRefusalCanonical(batchSeq, rows, rowRoot){
        const keys = normalizedRefusedRows(rows).map(row => row.kind + ':' + row.key);
        if(rowRoot) return 'XANCROOTREF|' + String(batchSeq) + '|' + String(rowRoot) + '|' + keys.join('|');
        return 'XANCROWREF|' + String(batchSeq) + '|' + keys.join('|');
    },

    // Verifies a built archive against local state before it is proposed. Rows that fail
    // deterministically are quarantined and dropped, the archive is rebuilt through the
    // caller's own builder, and the rest still publishes. A verdict with no refused row is a
    // deferral and a status names why the round must wait.
    async selfVerifiedArchive({ network, cp, rows, rewardRows, archive, rebuild }){
        const quarantineReady = this.db && typeof this.db.setAnchorRowQuarantine === 'function' &&
            typeof this.db.doQuery === 'function' && this.db.pool;
        const verdict = quarantineReady ? await this.verifyArchiveRows(
            JSON.parse(archive.json), Number(cp.snapshot_block), network) : { ok: true, refused: [] };
        if(verdict.ok) return { archive, rewardRows };
        if(verdict.refused.length === 0) return { status: 'self_verification_deferred' };
        await this.quarantineArchiveRows(network, verdict.refused);
        this.removeRefusedArchiveRows(rows, verdict.refused);
        const remainingRewards = rewardRows.filter(({ row }) => rows.rewards.includes(row));
        if(this.archiveEmptyAfterResolution(rows, remainingRewards)) return { status: 'empty_after_quarantine' };
        const rebuilt = await rebuild(remainingRewards);
        const remaining = await this.verifyArchiveRows(
            JSON.parse(rebuilt.json), Number(cp.snapshot_block), network);
        if(!remaining.ok) return { status: 'self_verification_deferred' };
        return { archive: rebuilt, rewardRows: remainingRewards };
    },

    async quarantineArchiveRows(network, refused){
        const rows = normalizedRefusedRows(refused);
        for(const row of rows){
            const sourceEntry = (refused || []).find(candidate => candidate &&
                String(candidate.kind) === row.kind && String(candidate.key) === row.key);
            const source = sourceEntry && sourceEntry.row || {};
            await this.db.setAnchorRowQuarantine(
                String(network || ''), row.kind, row.key, archiveRowHash(source), row.reason);
            logger.warn('StateAnchorPublisher: quarantined archive row network=' + String(network || '') +
                ' kind=' + row.kind + ' key=' + row.key + ' reason=' + row.reason);
        }
        if(rows.length) this._archiveQuarantineCount = Math.max(0, Number(this._archiveQuarantineCount) || 0) + rows.length;
        return rows.length;
    },

    async reverifyArchiveQuarantine(network, verifyOne){
        if(!this.db || typeof this.db.findAnchorRowQuarantineDue !== 'function' ||
           typeof this.db.doQuery !== 'function' || !this.db.pool) return 0;
        const now = Date.now();
        if(this._archiveQuarantineCheckedAt && now - this._archiveQuarantineCheckedAt < REVERIFY_MS) return 0;
        this._archiveQuarantineCheckedAt = now;
        const rows = await this.db.findAnchorRowQuarantineDue(String(network || ''), Math.floor(REVERIFY_MS / 1000));
        let released = 0;
        for(const row of (rows || [])){
            const ok = verifyOne ? await verifyOne(row) : await this.reverifyQuarantinedArchiveRow(row);
            if(!ok) continue;
            await this.db.releaseAnchorRowQuarantine(row.network, row.kind, row.row_key);
            released++;
            logger.info('StateAnchorPublisher: released archive quarantine network=' + row.network +
                ' kind=' + row.kind + ' key=' + row.row_key);
        }
        if(released) this._archiveQuarantineCount = Math.max(0, (Number(this._archiveQuarantineCount) || 0) - released);
        return released;
    },

    async reverifyQuarantinedArchiveRow(entry){
        let held;
        let row;
        const parts = String(entry.row_key || '').split(':');
        if(entry.kind === 'matches'){
            held = await this.db.getCrossChainMatchByMatchId(entry.row_key);
            row = held && held[0] ? canonicalForms.serializeMatch(held[0]) : null;
            return !!row && this.verifyArchivedMatch(row);
        }
        if(entry.kind === 'calls'){
            const phase = parts.pop();
            held = await this.db.getCrossChainCallByCallIdAndPhase(parts.join(':'), phase);
            row = held && held[0] ? canonicalForms.serializeCall(held[0]) : null;
            return !!row && this.verifyArchivedCall(row);
        }
        if(entry.kind === 'rewards'){
            const qualifier = parts.pop();
            const pubkey = parts.pop();
            const round = parts.pop();
            const rewardType = parts.join(':');
            held = await this.db.findValidatorRewardsByRewardType(rewardType, Number(round), Number(qualifier));
            const reward = (held || []).find(candidate =>
                String(candidate.validator_pubkey).toLowerCase() === String(pubkey).toLowerCase());
            if(!reward || !this.hub || !this.hub.rewardTracker) return false;
            const source = await this.hub.rewardTracker.resolveSourceByPubkey(
                String(pubkey).toLowerCase(), Number(reward.block_index));
            row = canonicalForms.serializeReward(reward, source);
            return this.verifyArchivedReward(row, { network: entry.network });
        }
        if(entry.kind === 'bridge_transfers'){
            held = await this.db.getBridgeTransferByTransferId(entry.row_key);
            row = held && held[0] ? this.serializeBridgeTransfer(held[0]) : null;
            return !!row && this.verifyArchivedBridgeTransfer(row);
        }
        if(entry.kind === 'policy_snapshots'){
            held = await this.db.getPolicySnapshotBySnapshotId(entry.row_key);
            row = held && held[0] ? this.serializePolicySnapshot(held[0]) : null;
            return !!row && this.verifyArchivedPolicySnapshot(row);
        }
        if(entry.kind === 'list_snapshots'){
            held = await this.db.getListSnapshotBySnapshotId(entry.row_key);
            row = held && held[0] ? this.serializeListSnapshot(held[0]) : null;
            return !!row && this.verifyArchivedListSnapshot(row, { network: entry.network });
        }
        if(entry.kind === 'state_checkpoints'){
            const checkpointSeq = parts.pop();
            const network = parts.pop();
            held = await this.db.getStateCheckpointByChainAndNetworkAndCheckpointSeq(
                parts.join(':'), network, Number(checkpointSeq));
            row = held && held[0] ? this.serializeStateCheckpoint(held[0]) : null;
            return !!row && this.verifyArchivedStateCheckpoint(row, { network: entry.network });
        }
        if(entry.kind === 'price_tombstones'){
            const coinPair = parts.slice(1).join(':');
            held = await this.db.getPriceTombstoneByRoundAndPair(Number(parts[0]), coinPair);
            row = held && held[0] ? this.serializePriceTombstone(held[0]) : null;
            return !!row && this.verifyArchivedPriceTombstone(row, { price_snapshots: [] });
        }
        return false;
    },

    removeRefusedArchiveRows(rows, refused){
        const blocked = new Set(normalizedRefusedRows(refused).map(row => row.kind + '\0' + row.key));
        const selectionKinds = {
            matches: 'matches', calls: 'calls', rewards: 'rewards', bridge_transfers: 'bridges',
            policy_snapshots: 'policies', list_snapshots: 'lists', state_checkpoints: 'checkpoints',
            price_snapshots: 'prices', price_tombstones: 'tombstones'
        };
        for(const [kind, selection] of Object.entries(selectionKinds)){
            rows[selection] = (rows[selection] || []).filter(row =>
                !blocked.has(kind + '\0' + archiveRowKey(kind, row)));
        }
        return rows;
    }
};
