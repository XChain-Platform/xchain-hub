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
 * XChain Hub - ANCHOR canonical forms
 *
 * The deterministic publisher ordering and the fixed-key-order record shapes
 * the leader, the follower verifier and recovery must all produce byte for byte.
 * StateAnchorPublisher carries them as its statics, and the part modules call
 * them here, so no part has to require the class file back.
 *
 ********************************************************************/

'use strict';

const crypto = require('crypto');
const { archiveBodyDigestFields, archiveBodyDigestAdmitted } = require('./archive/content_binding/body_digest_gate.js');
const checkpointForms = require('../checkpoint_engine/canonical_forms.js');
const { hasSupersedeFields } = require('../checkpoint_engine/supersede_suffix.js');
const eq = require('../../consensus/equivocation_header.js');
const swq = require('../../consensus/stake_weighted_quorum.js');
const { resolveQuorumNetwork } = require('../quorum_network.js');
const ValidatorIdentity = require('../../validators/identity.js');
const { activeAt } = require('../../consensus/gate_registry.js');
const { foldArchiveSuffix } = require('./fold/wrapper_canonical.js');
const { foldArchiveSplitter, NO_HEAD_ROOM } = require('./fold/archive_head_budget.js');
const { foldArchiveAnchorRequest, foldArchiveRowMatches } = require('./fold/archive_existence.js');
const { listIdsOf } = require('./archive/list/list_rows_select.js');
const recordShapes = require('./canonical/record_shapes.js');
const { publisherRowRootGateReady } = require('./archive/root/row_root.js');
const { rootArchiveCanonical, rootArchiveRoundId } = require('./archive/root/root_canonical.js');
const ANCHOR_FOLD_GATE = 'anchor_fold_activation.ANCHOR_FOLD_ACTIVATION';
// Folds send and reward only v3; a non-v3 row (say a v1 archive head) is undetermined, never adopted
const FOLD_SECTION_VERSION = 3;
async function buildSizedFoldArchive(ctx, network, batchSeq, rows, snapshotBlock, rewards, splitter){
    try {
        return await ctx.buildSizedArchive(network, batchSeq, rows, snapshotBlock, rewards, splitter);
    } catch(error){
        if(error && error.code === NO_HEAD_ROOM) return null;
        throw error;
    }
}
// The fold height is the current DOGE tip, while the indexer checks the mined
// DOGE height. A reorg below activation after broadcast can therefore reject an
// already-sent v3 action. Missing DOGE height resolution defers the decision.
function isAnchorFoldActive(blockIndex, network){
    return activeAt(ANCHOR_FOLD_GATE, String(network || ''), 'DOGE', blockIndex, null);
}
function isArchiveAnchorRow(row){
    return !!row && row.match_batch_seq !== null && row.match_batch_seq !== undefined;
}

function isCheckpointAnchorRow(row){
    return !!row && row.checkpoint_chain !== null && row.checkpoint_chain !== undefined &&
           String(row.checkpoint_chain) !== '';
}

function foldArchiveCanonical(checkpoint, batchSeq, count, crc, totalChunks, bodySha256){
    // Refuse a supersession marker as the wrapper: the fold canonical has no SUPERSEDE
    // segment, so its bytes would differ from what the light client rebuilds for that row.
    if(hasSupersedeFields(checkpoint))
        throw new Error('fold wrapper checkpoint ' + checkpoint.chain + '/' + checkpoint.network + ' seq ' +
                        checkpoint.checkpoint_seq + ' carries supersession fields; the fold canonical has no SUPERSEDE segment');
    let raw = checkpointForms.rawCanonicalCheckpoint(checkpoint) +
              checkpointForms.checkpointRootSuffix(checkpoint) + foldArchiveSuffix({
                  MATCH_BATCH_SEQ: batchSeq, MATCH_COUNT: count, BATCH_CRC32: crc, TOTAL_CHUNKS: totalChunks,
                  BODY_SHA256: bodySha256 });
    if(eq.isEquivHeaderActive(checkpoint.snapshot_block, checkpoint.network))
        return eq.buildEquivCanonical(eq.ENGINE_TAGS.CHECKPOINT,
            checkpointForms.archiveRoundId(checkpoint, batchSeq), 0, raw);
    return raw;
}

function foldArchiveResult(ctx, cp, batchSeq, archive, wire, splitter, wrapperSectionIndex,
                           signatures, canonical, signingSet, rows, rewardRows){
    return {
        cp, batchSeq, count: archive.count, crc: wire.crc, b64: wire.b64, chunks: wire.chunks,
        ...(wire.body_sha256 != null ? { body_sha256: wire.body_sha256 } : {}),
        headChars: splitter.headChars,
        wrapperSectionIndex, signatures, canonical, validators: signingSet,
        weighted: swq.isStakeWeightedQuorumActive(Number(cp.snapshot_block),
                                                   resolveQuorumNetwork(cp, ctx.network)),
        matchIds: rows.matches.map(m => ({ match_id: m.match_id, status: m.status })),
        callIds: rows.calls.map(c => ({ call_id: c.call_id, phase: c.phase, status: c.status })),
        rewardIds: rewardRows.map(({row}) => ({
            reward_type: String(row.reward_type), round_number: Number(row.round_number),
            validator_pubkey: String(row.validator_pubkey).toLowerCase(),
            round_qualifier: Number(row.round_qualifier || 0)
        })),
        bridgeIds: rows.bridges.map(r => ({ transfer_id: String(r.transfer_id), status: String(r.status) })),
        policyIds: rows.policies.map(r => ({ snapshot_id: String(r.snapshot_id) })),
        listIds: listIdsOf(rows.lists),
        checkpointIds: rows.checkpoints.map(r => ({
            chain: String(r.chain), network: String(r.network), checkpoint_seq: Number(r.checkpoint_seq)
        })),
        priceIds: rows.prices.map(r => ({
            round_number: Number(r.round_number), coin_pair: String(r.coin_pair),
            status: String(r.status), batch_block_time: Number(r.batch_block_time), reference_block: Number(r.reference_block), source_action_index: r.source_action_index == null ? null : Number(r.source_action_index),
            proof_sha: crypto.createHash('sha256').update(String(r.consensus_proof)).digest('hex')
        })),
        tombstoneIds: rows.tombstones.map(r => ({
            round_number: Number(r.round_number), coin_pair: String(r.coin_pair)
        }))
    };
}
const foldPublisherMethods = {
    async buildFoldArchiveSection(group, network){
        if(!this.db || typeof this.db.findCrossChainMatchesByBatchSeq !== 'function' ||
           typeof this.db.findCrossChainCallsByBatchSeq !== 'function') return null;
        let rows = await this.gatherArchiveRows(network);
        if(!rows) return null;
        let ordered = this.orderedBundleSections(group);
        let wrapperSectionIndex = ordered.findIndex(s => String(s.chain) === 'BTC');
        if(wrapperSectionIndex < 0) wrapperSectionIndex = 0;
        if(!ordered[wrapperSectionIndex]) return null;
        let wrapper = ordered[wrapperSectionIndex];
        let cp = this.cpFromRow(wrapper);
        if(this.archiveRoundIntentHeld(await this.getLiveArchiveIntent(network), network)) return null;
        let batchSeq = await this.getNextBatchSeq();
        if(this.ownArchiveSeqFloorUnknown() || this.foldSeqSpentByOwnAddress(batchSeq)) return null;
        let rewardRows = await this.resolveArchiveRewardSources(rows.rewards);
        if(this.archiveEmptyAfterResolution(rows, rewardRows)) return null;
        let signingSet = await this.archiveSigningSet(cp);
        if(!signingSet || this.archiveSigningSetUnresolved(signingSet, cp, batchSeq)) return null;
        let me = this.identity ? this.identity.getPubkeyHex().toLowerCase() : null;
        let splitter = await foldArchiveSplitter(
            this, ordered, network, batchSeq, wrapperSectionIndex, signingSet, me);
        if(!splitter) return null;
        let archive = await buildSizedFoldArchive(
            this, network, batchSeq, rows, cp.snapshot_block, rewardRows, splitter);
        if(!archive) return null;
        if(rows.cappedOrTrimmed) this._leaderRetryDue = true;
        let wire = Object.assign(this.archiveWire(archive.json, splitter), archiveBodyDigestFields(archive.json, cp));
        let canonical = foldArchiveCanonical(wrapper, batchSeq, archive.count, wire.crc, wire.chunks.length, wire.body_sha256);
        return foldArchiveResult(this, cp, batchSeq, archive, wire, splitter, wrapperSectionIndex,
                                 [], canonical, signingSet, rows, rewardRows);
    },

    async finalizeFoldArchiveSection(draft){
        if(!draft || !(await this.claimArchiveWrapperSlot(draft.canonical))) return null;
        const me = this.identity ? this.identity.getPubkeyHex().toLowerCase() : null;
        if(me && draft.validators.some(v => String(v.pubkey).toLowerCase() === me))
            draft.signatures.push({ pubkey: me, sig: this.identity.sign(draft.canonical) });
        return draft;
    },

    foldArchiveRequest(round){
        if(!this.archiveWrapperSlotHeld(round.canonical)) return null;
        return {
            ...(round.body_sha256 != null ? { body_sha256: round.body_sha256 } : {}),
            checkpoint: round.cp, wrapper_section_index: round.wrapperSectionIndex,
            batch_seq: round.batchSeq, match_count: round.count,
            batch_crc32: round.crc, total_chunks: round.chunks.length,
            archive_b64: round.b64,
            sig_pubkey: this.identity.getPubkeyHex().toLowerCase(),
            sig: this.identity.sign(round.canonical)
        };
    },

    // The bundle verdict supplies the sender election check. Observe its signed archive
    // request before a higher seq declines co-signing, but claim the wrapper slot only
    // after every archive check succeeds.
    async coSignFoldArchiveRequest(envelope, admitted){
        let d = envelope && envelope.data;
        let a = d && d.archive;
        if(!this.identity || !a || !a.checkpoint || !Array.isArray(d.sections)) return null;
        let sender = String(d.sig_pubkey || '').toLowerCase();
        let myPubkey = this.identity.getPubkeyHex().toLowerCase();
        if(!sender || sender === myPubkey || String(d.publisher || '').toLowerCase() !== sender) return null;
        if(!this.hub || typeof this.hub.resolveDogeLatestBlock !== 'function') return null;
        let resolved;
        try { resolved = await this.hub.resolveDogeLatestBlock(); }
        catch(_e){ return null; }
        if(resolved == null || !Number.isFinite(Number(resolved))) return null;
        const foldBlock = Number(resolved);
        if(!isAnchorFoldActive(foldBlock, String(d.network))) return null;
        let index = Number(a.wrapper_section_index);
        let sec = Number.isInteger(index) ? d.sections[index] : null;
        let cp = a.checkpoint;
        if(!sec || String(sec.chain) !== String(cp.chain) ||
           Number(sec.block_index) !== Number(cp.block_index) ||
           Number(sec.checkpoint_seq) !== Number(cp.checkpoint_seq)) return null;
        let local = await this.db.getStateCheckpointByChain(
            String(cp.chain), String(d.network), Number(cp.block_index), Number(cp.checkpoint_seq));
        let mine = this.ownArchiveWrapper(local, cp);
        let batchSeq = Number(a.batch_seq);
        if(!mine || !Number.isSafeInteger(batchSeq)) return null;
        let nextSeq = Number(await this.getNextBatchSeq());
        if(batchSeq < nextSeq) return null;
        if(!archiveBodyDigestAdmitted(a, mine)) return null;
        let canonical = foldArchiveCanonical(local[0], batchSeq, Number(a.match_count),
                                             String(a.batch_crc32), Number(a.total_chunks), a.body_sha256);
        if(!ValidatorIdentity.verify(canonical, String(a.sig || ''), sender)) return null;
        // Await admission before signing-set and body verification because this
        // observation also serves hubs that cannot co-sign or reject the body bytes.
        if((await admitted) !== true) return null;
        this.recordObservedArchiveLeader(batchSeq, sender, cp);
        if(nextSeq !== batchSeq) return null;
        let signingSet = await this.archiveSigningSet(mine);
        if(!signingSet.some(v => String(v.pubkey).toLowerCase() === myPubkey)) return null;
        let archive = this.decodeArchiveProposal(a);
        if(!archive || !(await this.verifyArchiveAgainstLocal(
            archive, Number(mine.snapshot_block), mine.network))) return null;
        if(!(await this.claimArchiveWrapperSlot(canonical))) return null;
        return {
            batchSeq: Number(a.batch_seq), sender, cp, archive, batchCrc32: String(a.batch_crc32).toLowerCase(),
            matchCount: Number(a.match_count), totalChunks: Number(a.total_chunks),
            reply: {
                network: String(d.network), snapshot_block: Number(d.snapshot_block),
                sig_pubkey: myPubkey, sig: '', archive_sig: this.identity.sign(canonical)
            }
        };
    },
    armFoldArchiveRound(round, bundle){
        let waitMs = Math.max(1, Math.min(Number(this.archiveFoldSubdeadlineMs) || 1000,
                                         Number(this.roundTimeoutMs) || 30000));
        round.bundleNetwork = String(bundle && bundle.network != null ? bundle.network : round.cp.network);
        round.bundleSnapshotBlock = Number(bundle && bundle.snapshot_block != null ? bundle.snapshot_block : round.cp.snapshot_block);
        round.signatures = new Map((round.signatures || []).map(s => [String(s.pubkey).toLowerCase(), String(s.sig)]));
        round.done = false;
        round.result = new Promise(resolve => { round.resolve = resolve; });
        this._foldArchiveRound = round;
        round.timer = setTimeout(() => this.finishFoldArchiveRound(round, null), waitMs);
        if(round.timer.unref) round.timer.unref();
        this.checkFoldArchiveQuorum(round);
    },
    finishFoldArchiveRound(round, result){
        if(!round || round.done) return;
        round.done = true;
        if(round.timer) clearTimeout(round.timer);
        round.timer = null;
        if(this._foldArchiveRound === round) this._foldArchiveRound = null;
        round.resolve(result);
    },
    checkFoldArchiveQuorum(round){
        if(!round || round.done) return;
        let signatures = Array.from(round.signatures, ([pubkey, sig]) => ({ pubkey, sig }));
        if(!this.quorumVerified(round.canonical, signatures, round.validators, round.weighted)) return;
        round.signatures = signatures;
        this.finishFoldArchiveRound(round, round);
    },

    acceptFoldArchiveSignature(d){
        let round = this._foldArchiveRound;
        if(!round || round.done || !d || !d.archive_sig) return;
        if(String(d.network) !== round.bundleNetwork || Number(d.snapshot_block) !== round.bundleSnapshotBlock) return;
        let pubkey = String(d.sig_pubkey || '').toLowerCase();
        if(!round.validators.some(v => String(v.pubkey).toLowerCase() === pubkey)) return;
        if(!ValidatorIdentity.verify(round.canonical, String(d.archive_sig), pubkey)) return;
        round.signatures.set(pubkey, String(d.archive_sig));
        this.checkFoldArchiveQuorum(round);
    },

    async collectFoldArchive(group, network){
        if(typeof this.collectRootArchive === 'function'){
            const ordered = this.orderedBundleSections(group);
            let wrapperIndex = ordered.findIndex(section => String(section.chain) === 'BTC');
            if(wrapperIndex < 0) wrapperIndex = 0;
            const wrapper = ordered[wrapperIndex];
            const cp = wrapper && this.cpFromRow(wrapper);
            if(cp && await publisherRowRootGateReady(this, cp)){
                // Refresh the own spent seq before the subdeadline starts, so the read never eats it
                await this.refreshOwnArchiveSeqFloor();
                return this.raceFoldDeadline(control => this.collectRootArchive(group, network, control));
            }
        }
        // Refresh the own spent seq before the subdeadline starts, so the read never eats it
        await this.refreshOwnArchiveSeqFloor();
        let draft = await this.raceFoldDeadline(() => this.buildFoldArchiveSection(group, network));
        return draft ? this.finalizeFoldArchiveSection(draft) : null;
    },

    // Runs one archive collection against the fold sub-deadline and answers null when the
    // deadline wins. The collection gets an expiry flag so one that finishes late can stop
    // before it claims a wrapper slot or stores a body for a section nobody will publish.
    async raceFoldDeadline(collect){
        let waitMs = Math.max(1, Math.min(Number(this.archiveFoldSubdeadlineMs) || 1000,
                                         Number(this.roundTimeoutMs) || 30000));
        let control = { expired: false };
        let timer;
        let timeout = new Promise(resolve => {
            timer = setTimeout(() => { control.expired = true; resolve(null); }, waitMs);
            if(timer.unref) timer.unref();
        });
        try { return await Promise.race([collect(control), timeout]); }
        finally { if(timer) clearTimeout(timer); }
    },

    suppressLegacyArchiveLeg(){
        if(this._archiveRound || this._archivePublishing) return;
        this._archivePublishing = { folded: true };
    },

    async findExistingFoldedBundle(sections, archiveSection){
        let ix = this.indexers && this.indexers.DOGE;
        if(!ix || !ix.url) throw new Error('no DOGE indexer wired');
        let txid = null;
        let accept = (row, predicate) => {
            if(!row || row.error) throw new Error('anchor lookup failed: ' + (row && row.error));
            if(!row.exists || /^invalid/i.test(String(row.status || ''))) return null;
            if(!predicate(row)) throw new Error('anchor lookup omitted required row attributes');
            return row.txid ? String(row.txid).toLowerCase() : null;
        };
        for(let section of (sections || [])){
            let requested = {
                chain: String(section.chain), network: String(section.network), version: FOLD_SECTION_VERSION,
                block_index: Number(section.block_index), checkpoint_seq: Number(section.checkpoint_seq)
            };
            let row = await this.indexerCall('DOGE', 'getanchoraction', requested);
            let found = accept(row, r => isCheckpointAnchorRow(r) && Number(r.version) === FOLD_SECTION_VERSION &&
                String(r.checkpoint_chain) === requested.chain &&
                String(r.checkpoint_network) === requested.network &&
                Number(r.block_index) === requested.block_index &&
                Number(r.checkpoint_seq) === requested.checkpoint_seq);
            if(found === null) return null;
            if(txid === null) txid = found;
            else if(txid !== found) return null;
        }
        if(archiveSection){
            let requested = foldArchiveAnchorRequest(archiveSection, this.dogeAddress);
            let method = Number(archiveSection.form) === 2
                ? 'getarchiveanchorbyroot' : 'getarchiveanchor';
            let row = await this.indexerCall('DOGE', method, requested);
            let found = accept(row, r => foldArchiveRowMatches(r, requested, archiveSection));
            if(found === null) return null;
            if(txid === null) txid = found;
            else if(txid !== found) return null;
        }
        return txid ? { exists: true, txid, version: FOLD_SECTION_VERSION } : null;
    },

    async completeFoldArchive(archiveSection, signer, txid){
        if(!archiveSection) return;
        // Record the possibly spent seq before any database bookkeeping can fail.
        this.noteOwnArchiveSeq(archiveSection.batchSeq);
        await this.markArchiveSent(String(archiveSection.cp.network), archiveSection.batchSeq, txid);
        let broadcaster = signer && signer.broadcastFn
            ? signer.broadcastFn : ((p) => this.defaultBroadcast(p, signer, { allowUnconfirmed: true }));
        let lostChunks = Number(archiveSection.form) === 2 ? 0 :
            await this.broadcastArchiveChunks(archiveSection, archiveSection.batchSeq,
                                              broadcaster, archiveSection.cp);
        // Count a partial archive's seq as consumed, as followers do from our FINALIZED: its
        // rows may stamp nothing, and the fold co-sign needs every hub to draw the same next seq
        if(lostChunks > 0) this.noteConsumedBatchSeq(archiveSection.batchSeq, 'own partial fold archive ' + txid,
                                                    'own-partial-fold');
        let ids = this.archiveBackfillIds(archiveSection, lostChunks, true, false);
        let backfillArgs = [archiveSection.batchSeq, ids.matchIds, txid, ids.callIds, ids.rewardIds,
                            ids.bridgeIds, ids.policyIds, ids.checkpointIds,
                            ids.priceIds, ids.tombstoneIds];
        if(ids.listIds && ids.listIds.length) backfillArgs.push(ids.listIds);
        await this.backfillBatch(...backfillArgs);
        if(Number(archiveSection.form) === 2 && typeof this.storeAnchoredRootArchive === 'function')
            await this.storeAnchoredRootArchive({
                network: String(archiveSection.cp.network), rowRoot: archiveSection.rowRoot,
                author: this.identity.getPubkeyHex().toLowerCase(), batchSeq: archiveSection.batchSeq,
                rowCount: archiveSection.rowCount, matchCount: archiveSection.matchCount,
                bodyJson: archiveSection.bodyJson, anchorTxid: String(txid)
            });
        await this.settleArchiveIntent(String(archiveSection.cp.network), archiveSection.batchSeq);
        this.announceArchiveFinalized(archiveSection, txid, ids);
    }
};

module.exports = {

    isAnchorFoldActive,
    isArchiveAnchorRow,
    isCheckpointAnchorRow,
    hasSupersedeFields,
    foldArchiveCanonical,
    rootArchiveCanonical,
    rootArchiveRoundId,
    foldPublisherMethods,
    ...recordShapes,

    // Deterministic publisher ordering (AttestationRound's responsible-set
    // idiom): sort the eligible set by SHA256(key ‖ pubkey) ascending. Every
    // hub computes the identical order from the block-boundary snapshot.
    hashOrder(key, pubkeys){
        return (pubkeys || []).map(pk => {
            let p = String(pk).toLowerCase();
            return { pubkey: p, hash: crypto.createHash('sha256').update(key, 'utf8').update(p, 'utf8').digest('hex') };
        }).sort((a, b) => (a.hash < b.hash) ? -1 : (a.hash > b.hash ? 1 : 0)).map(e => e.pubkey);
    },

};
