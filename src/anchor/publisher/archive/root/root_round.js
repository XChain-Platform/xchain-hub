/*********************************************************************
 *
 * Copyright © 2025-2026 Dankest, LLC
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * XChain Hub - row-root archive leader round
 *
 ********************************************************************/

'use strict';

const crypto = require('crypto');
const canonicalForms = require('../../canonical_forms.js');
const { archiveRootCommitment, archiveRowTotal } = require('./row_root.js');
const { selfVerifiedArchive } = require('../quarantine.js');
const { bftQuorumOrSingle } = require('../../../../lib/bft_quorum.js');
const { listIdsOf } = require('../list/list_rows_select.js');
const swq = require('../../../../consensus/stake_weighted_quorum.js');
const { resolveQuorumNetwork } = require('../../../quorum_network.js');
const { ARCHIVE_MAX_JSON_BYTES, ANCHOR_ROOT_MAX_ROWS, XANCROOT_SIGN_REQ } = require('../../constants.js');
const { getLogger } = require('../../../../observability');
const logger = getLogger();

function rootIds(rows, rewardRows){
    return {
        matchIds: rows.matches.map(row => ({ match_id: row.match_id, status: row.status })),
        callIds: rows.calls.map(row => ({ call_id: row.call_id, phase: row.phase, status: row.status })),
        rewardIds: rewardRows.map(({row}) => ({
            reward_type: String(row.reward_type), round_number: Number(row.round_number),
            validator_pubkey: String(row.validator_pubkey).toLowerCase(),
            round_qualifier: Number(row.round_qualifier || 0)
        })),
        bridgeIds: rows.bridges.map(row => ({ transfer_id: String(row.transfer_id), status: String(row.status) })),
        policyIds: rows.policies.map(row => ({ snapshot_id: String(row.snapshot_id) })),
        listIds: listIdsOf(rows.lists),
        checkpointIds: rows.checkpoints.map(row => ({
            chain: String(row.chain), network: String(row.network), checkpoint_seq: Number(row.checkpoint_seq)
        })),
        priceIds: rows.prices.map(row => ({
            round_number: Number(row.round_number), coin_pair: String(row.coin_pair),
            status: String(row.status), batch_block_time: Number(row.batch_block_time),
            reference_block: Number(row.reference_block),
            source_action_index: row.source_action_index == null ? null : Number(row.source_action_index),
            proof_sha: crypto.createHash('sha256').update(String(row.consensus_proof)).digest('hex')
        })),
        tombstoneIds: rows.tombstones.map(row => ({
            round_number: Number(row.round_number), coin_pair: String(row.coin_pair)
        }))
    };
}

async function sizedRootArchive(ctx, network, batchSeq, rows, snapshotBlock, rewards){
    let archive = await ctx.buildArchive(network, batchSeq, rows.matches, snapshotBlock,
        rows.calls, rewards, rows);
    // The body is bounded by bytes and by the one signed row-count cap; trimming drops
    // trailing eligible rows and they ride the next batch.
    const overBy = () => Math.max(
        Buffer.byteLength(archive.json, 'utf8') / ARCHIVE_MAX_JSON_BYTES,
        archiveRowTotal(JSON.parse(archive.json)) / ANCHOR_ROOT_MAX_ROWS);
    while(overBy() > 1){
        if(!ctx.trimTrailingArchiveRows(rows, overBy()))
            throw new Error('archive exceeds the root body limits');
        rows.cappedOrTrimmed = true;
        archive = await ctx.buildArchive(network, batchSeq, rows.matches, snapshotBlock,
            rows.calls, rewards, rows);
    }
    return archive;
}

// Signs the full wrapper row, roots included, as the fold leader does: every verifier
// rebuilds the section's plain checkpoint canonical, and cpFromRow drops the roots.
function rootWrapperCanonical(wrapper, batchSeq, commitment){
    return canonicalForms.rootArchiveCanonical(wrapper, batchSeq,
        commitment.rowCount, commitment.matchCount, commitment.rowRoot);
}

async function storeRootBody(ctx, section, status){
    const method = status === 'proposed' ? 'storeProposedRootArchive' : 'storeSignedRootArchive';
    if(typeof ctx[method] !== 'function') return;
    const author = ctx.identity ? ctx.identity.getPubkeyHex().toLowerCase() : '';
    await ctx[method]({
        network: String(section.cp.network), rowRoot: section.rowRoot,
        author, batchSeq: section.batchSeq,
        rowCount: section.rowCount, matchCount: section.matchCount,
        bodyJson: section.bodyJson, status
    });
}

// A round that reached quorum keeps its body as signed. One that did not drops an
// unsigned proposal so it can never be mistaken for a batch that may still anchor.
async function settleRootBody(ctx, round, done){
    if(done) return storeRootBody(ctx, round, 'signed');
    if(ctx.db && typeof ctx.db.updateAnchorRootBatchAbandoned === 'function')
        await ctx.db.updateAnchorRootBatchAbandoned(String(round.cp.network), round.rowRoot);
}

module.exports = {
    // The caller refreshes the own seq floor and races this against the fold sub-deadline;
    // `control.expired` turns true when the deadline wins, and a late finish then stops
    // before it claims the wrapper slot or stores a body.
    async collectRootArchive(group, network, control = {}){
        let rows = await this.gatherArchiveRows(network);
        if(!rows) return null;
        const ordered = this.orderedBundleSections(group);
        let wrapperSectionIndex = ordered.findIndex(section => String(section.chain) === 'BTC');
        if(wrapperSectionIndex < 0) wrapperSectionIndex = 0;
        const wrapper = ordered[wrapperSectionIndex];
        if(!wrapper) return null;
        const cp = this.cpFromRow(wrapper);
        if(this.archiveRoundIntentHeld(await this.getLiveArchiveIntent(network), network)) return null;
        const batchSeq = await this.getNextBatchSeq();
        if(this.ownArchiveSeqFloorUnknown() || this.foldSeqSpentByOwnAddress(batchSeq)) return null;
        let rewardRows = await this.resolveArchiveRewardSources(rows.rewards);
        if(this.archiveEmptyAfterResolution(rows, rewardRows)) return null;
        let archive = await sizedRootArchive(this, network, batchSeq, rows,
            cp.snapshot_block, rewardRows);
        const verified = await selfVerifiedArchive.call(this, {
            network, cp, rows, rewardRows, archive,
            rebuild: remaining => sizedRootArchive(this, network, batchSeq, rows, cp.snapshot_block, remaining)
        });
        if(verified.status){
            logger.info('StateAnchorPublisher: root archive deferred: ' + verified.status);
            return null;
        }
        if(control.expired) return null;
        archive = verified.archive;
        rewardRows = verified.rewardRows;
        const body = JSON.parse(archive.json);
        const commitment = archiveRootCommitment(body);
        const signingSet = await this.archiveSigningSet(cp);
        if(!signingSet || this.archiveSigningSetUnresolved(signingSet, cp, batchSeq)) return null;
        const canonical = rootWrapperCanonical(wrapper, batchSeq, commitment);
        if(control.expired) return null;
        if(!(await this.claimArchiveWrapperSlot(canonical)) || control.expired) return null;
        const me = this.identity ? this.identity.getPubkeyHex().toLowerCase() : null;
        const validators = signingSet.map(member => ({
            pubkey: String(member.pubkey).toLowerCase(),
            source: String(member.source != null ? member.source : ''),
            weight: String(member.amount != null ? member.amount : '0')
        }));
        if(signingSet.truncated === true) validators.truncated = true;
        const signatures = [];
        if(me && validators.some(member => member.pubkey === me))
            signatures.push({ pubkey: me, sig: this.identity.sign(canonical) });
        const section = Object.assign({
            form: 2, cp, batchSeq, wrapperSectionIndex, canonical,
            rowRoot: commitment.rowRoot, rowCount: commitment.rowCount,
            matchCount: commitment.matchCount, count: commitment.matchCount,
            archiveBody: body, quorum: bftQuorumOrSingle(validators.length, 1),
            bodyJson: archive.json, archive_b64: this.archiveWire(archive.json).b64,
            chunks: [], signatures, validators,
            weighted: swq.isStakeWeightedQuorumActive(Number(cp.snapshot_block),
                resolveQuorumNetwork(cp, this.network)),
            headChars: 90
        }, rootIds(rows, rewardRows));
        if(rows.cappedOrTrimmed) this._leaderRetryDue = true;
        await storeRootBody(this, section, 'proposed');
        return section;
    },

    armRootArchiveRound(round, bundle){
        const waitMs = Math.max(1, Math.min(Number(this.archiveFoldSubdeadlineMs) || 1000,
            Number(this.roundTimeoutMs) || 30000));
        round.bundleNetwork = String(bundle.network);
        round.bundleSnapshotBlock = Number(bundle.snapshot_block);
        round.signatures = new Map(round.signatures.map(signature => [signature.pubkey, signature.sig]));
        round.done = false;
        round.result = new Promise(resolve => { round.resolve = resolve; });
        this._foldArchiveRound = round;
        const request = {
            network: round.bundleNetwork, snapshot_block: round.bundleSnapshotBlock,
            checkpoint: round.cp, wrapper_section_index: round.wrapperSectionIndex,
            batch_seq: round.batchSeq, row_count: round.rowCount,
            match_count: round.matchCount, row_root: round.rowRoot,
            archive_b64: round.archive_b64,
            sig_pubkey: this.identity.getPubkeyHex().toLowerCase(),
            sig: this.identity.sign(round.canonical)
        };
        this.peerManager.broadcast(XANCROOT_SIGN_REQ, request);
        round.result.then(done => settleRootBody(this, round, done)).catch(error =>
            logger.warn('StateAnchorPublisher: root body bookkeeping failed: ' + (error && error.message)));
        round.timer = setTimeout(() => this.finishFoldArchiveRound(round, null), waitMs);
        if(round.timer.unref) round.timer.unref();
        this.checkRootArchiveQuorum(round);
    },

    checkRootArchiveQuorum(round){
        if(!round || round.done) return;
        const signatures = Array.from(round.signatures,
            ([pubkey, sig]) => ({ pubkey, sig }));
        if(!this.quorumVerified(round.canonical, signatures, round.validators, round.weighted)) return;
        round.signatures = signatures;
        this.finishFoldArchiveRound(round, round);
    }
};
