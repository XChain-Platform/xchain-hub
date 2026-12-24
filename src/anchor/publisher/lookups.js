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
 * ANCHOR publisher - on-chain existence checks
 *
 * What the DOGE indexer says about an anchor: whether a checkpoint, a bundle, an
 * archive head or a chunk is already mined, so a lost ACK adopts it instead of
 * paying for a second one.
 *
 ********************************************************************/

'use strict';

const axios = require('axios');
const { REPLAY_STALE_STATUS, isNodeClassStatus } = require('../anchor_proof_binding.js');
const { replayNodeClassGateState } = require('./deferred_drain/replay_node_class.js');
const { MARKER_BUNDLE_VERSION, markerWireActive } = require('./bundle/marker_wire.js');
const { getLogger } = require('../../observability');
const logger = getLogger();

// ANCHOR versions that carry no light-client roots: the v1 archive head and the v2
// archive chunk. A denylist, so a future checkpoint version binds the roots by default
// (mirrors the indexer's checkpoint-section family, which this service cannot import).
const ROOTLESS_ANCHOR_VERSIONS = [1, 2];

module.exports = {

    // On-chain ANCHOR verification (XANC-ELECTED-FORGE-1 / XANC-V0DONE-SUPPRESS-1
    // residual). A peer's BUNDLE_DONE / FINALIZED announcement is authenticated (signed
    // by an elected sender) but its txid is SELF-ASSERTED: an elected-yet-Byzantine
    // publisher can announce a checkpoint it never actually anchored on DOGE,
    // suppressing the real anchor (bogus anchor_txid stamp) or minting itself a
    // reward. Confirm the anchor really landed by asking OUR OWN DOGE indexer for
    // the DECODED anchor_actions row for this checkpoint. `cp` is a raw
    // state_checkpoints row (our own quorum-agreed copy); its hashes are the bind.
    //
    // Returns the string 'verified' ONLY when the on-chain row exists, is not a
    // decoded-invalid, is buried >= XCHAIN_CONFIRMATIONS_DOGE deep, and its payload
    // hashes byte-match our checkpoint. Every other outcome returns a short reason
    // the caller treats as ABSTAIN (skip stamp+reward): 'no-indexer' (a hub with no
    // DOGE indexer wired fails closed, i.e. skips the receiver stamp+reward; wire
    // DOGE_INDEXER_URL fleet-wide before deploy), 'unreachable',
    // 'absent', 'absent:other-anchor', 'shallow' are the benign redundant-re-anchor
    // direction the receiver paths already tolerate; 'rejected:status' /
    // 'rejected:mismatch' / 'rejected:txid' / 'rejected:version' are a
    // positively-detected forge ('rejected:txid' only when a row came back carrying
    // a different txid).
    //
    // `expect` BINDS the announcement to a specific on-chain transaction:
    //   expect.txid    - the txid the peer announced (signed into the BUNDLE_DONE /
    //                    FINALIZED canonical), so an elected-but-Byzantine publisher
    //                    cannot point at a real-but-different anchor, nor at a
    //                    never-mined one (XANC-ELECTED-FORGE-1).
    //   expect.version - narrows to a specific ANCHOR version (the archive gate binds
    //                    the v1 head), since one checkpoint_seq carries both the v0
    //                    checkpoint bundle and the v1 archive anchor.
    //   expect.rejectVersions - a set of ANCHOR versions to REJECT when no single
    //                    exact version is expected (the BUNDLE_DONE checkpoint path passes
    //                    {1,2}, the archive-carrying set ARCHIVE_VERSIONS names in
    //                    findExistingCheckpointAnchor, so an archive anchor cannot pose
    //                    as a checkpoint anchor).
    //   expect.allowNodeClassStatus - when true, a NODE_CLASS_DEPENDENT_STATUS 'invalid'
    //                    status does not short-circuit to 'rejected:status' and must still
    //                    pass every depth, txid, version and hash check below. Only the
    //                    reward-attestation drain sets it, matching isRewardCandidateRow;
    //                    BUNDLE_DONE stamping and the archive gate stay strict.
    // Without `expect` this only proves "this checkpoint is anchored at depth".
    //
    // FAIL CLOSED against an un-upgraded indexer: one that predates the txid filter
    // silently ignores the param and returns no `txid`, so a caller that asked to bind
    // a txid gets 'no-txid-support' (ABSTAIN) rather than a false 'verified'. Roll the
    // DOGE indexers before the hubs.
    async verifyAnchorOnChain(cp, expect){
        if(!cp) return 'no-checkpoint';
        let ix = this.indexers && this.indexers.DOGE;
        if(!ix || !ix.url) return 'no-indexer';
        let want = expect || {};
        let wantTxid = want.txid ? String(want.txid).toLowerCase() : null;
        let res;
        try {
            let params = {
                chain: String(cp.chain), network: String(cp.network),
                block_index: Number(cp.block_index), checkpoint_seq: Number(cp.checkpoint_seq)
            };
            if(wantTxid)                 params.txid    = wantTxid;
            if(want.version != null)     params.version = Number(want.version);
            res = await this.indexerCall('DOGE', 'getanchoraction', params);
        } catch(e){
            logger.warn('StateAnchorPublisher: getanchoraction unreachable for ' + cp.chain + '/' + cp.network +
                         ' @ ' + cp.block_index + '/' + cp.checkpoint_seq + ': ' + (e && e.message));
            return 'unreachable';
        }
        if(want.allowNodeClassStatus === true && REPLAY_STALE_STATUS.test(String((res && res.status) || ''))){
            const state = await replayNodeClassGateState(this, cp.network, logger);
            want = Object.assign({}, want, { replayNodeClass: state === 'on' });
        }
        return this.anchorActionVerdict(res, cp, want, wantTxid);
    },

    // The verdict on one getanchoraction answer `res` for our checkpoint row `cp`, under
    // the binding verifyAnchorOnChain was asked for (`want`, with its lowercased txid).
    anchorActionVerdict(res, cp, want, wantTxid){
        if(!res || !res.exists){
            // The filtered lookup found nothing. `checkpoint_anchored` is computed from the
            // UNFILTERED rows, so it only says some anchor exists for this checkpoint
            // (one key routinely carries both a v0 bundle and a v1 archive head). An
            // announced tx that is still in the mempool misses the same way, so a miss is
            // undecided, never a forge: the caller queues it, and only an exact-txid row
            // at depth can stamp. A positive txid forge needs a returned row (below).
            if(wantTxid && res && res.checkpoint_anchored) return 'absent:other-anchor';
            return 'absent';
        }
        let status = String(res.status || '');
        if(/^invalid/i.test(status) &&
           !(want.allowNodeClassStatus === true && isNodeClassStatus(status, want.replayNodeClass))) return 'rejected:status';
        if(!(Number(res.confirmations) >= this.dogeConfirmations)) return 'shallow';
        // Re-check the binding client-side. The indexer already filtered, so this only
        // fires against an indexer that ignored the filter (pre-upgrade) or answered
        // inconsistently; either way we must not trust an unbound row.
        if(wantTxid){
            if(!res.txid) return 'no-txid-support';
            if(String(res.txid).toLowerCase() !== wantTxid) return 'rejected:txid';
        }
        if(want.version != null && Number(res.version) !== Number(want.version)) return 'rejected:version';
        // Reject a disallowed version even when no single exact version is
        // expected. The BUNDLE_DONE path accepts the CHECKPOINT-anchor version
        // ({0}) but must not accept an ARCHIVE anchor ({1,2}): one
        // checkpoint_seq carries both, and the 4-core-hash byte-match below
        // passes for a v1 archive whose wrapper is this same checkpoint, so
        // without this a Byzantine bundle publisher could name a confirmed v1
        // archive txid as proof of a v0 anchor (stamping the row fleet-wide and
        // mirroring a reward it never earned).
        if(Array.isArray(want.rejectVersions) &&
           want.rejectVersions.map(Number).includes(Number(res.version))) return 'rejected:version';
        // Byte-match the decoded on-chain payload against our own checkpoint. The
        // four core hashes are present on every checkpoint version; state_root and
        // block_merkle_root are compared on every version except the rootless
        // archive ones (ROOTLESS_ANCHOR_VERSIONS), so the v0 bundle and v3 fold
        // sections both bind the roots the checkpoint signers signed.
        if(!this.anchorHashEq(res.block_hash,    cp.block_hash)    ||
           !this.anchorHashEq(res.ledger_hash,   cp.ledger_hash)   ||
           !this.anchorHashEq(res.actions_hash,  cp.actions_hash)  ||
           !this.anchorHashEq(res.contract_hash, cp.contract_hash)) return 'rejected:mismatch';
        if(!ROOTLESS_ANCHOR_VERSIONS.includes(Number(res.version))){
            if(!this.anchorHashEq(res.state_root,        cp.state_root) ||
               !this.anchorHashEq(res.block_merkle_root, cp.block_merkle_root)) return 'rejected:mismatch';
        }
        return 'verified';
    },

    // Null-safe hex-hash equality for the on-chain payload byte-match. Both
    // null/empty compare equal (a version that legitimately carries no such hash);
    // a one-sided null is a mismatch. Case-insensitive: hex hashes may differ only
    // in case between the decoder's serialization and ours.
    anchorHashEq(a, b){
        let na = (a == null || a === '') ? null : String(a).toLowerCase();
        let nb = (b == null || b === '') ? null : String(b).toLowerCase();
        return na === nb;
    },

    // JSON-RPC to a per-coin indexer (byte-identical to the ReorgHandler /
    // CrossChainCallEngine helper). The hub attaches its x-api-key; getanchoraction
    // is a FEDERATION_READ_METHOD on the indexer.
    async indexerCall(coin, method, params){
        let ix = this.indexers[coin];
        if(!ix || !ix.url) throw new Error('no indexer url for ' + coin);
        let headers = { 'Content-Type': 'application/json' };
        if(ix.key) headers['x-api-key'] = ix.key;
        let resp = await axios.post(ix.url, { jsonrpc: '2.0', method, params: params || {}, id: 1 }, { headers, timeout: 15000 });
        if(resp.data && resp.data.error) throw new Error('indexer RPC error: ' + JSON.stringify(resp.data.error));
        return resp.data ? resp.data.result : null;
    },

    // Existence check for ONE SECTION of a checkpoint anchor (v0): asks our own
    // DOGE indexer whether this checkpoint already has a mined, non-invalid
    // anchor. Returns { exists: true, txid } / null (definitively absent);
    // THROWS when undetermined (no indexer wired, unreachable, error reply), so
    // broadcastWithRetry can distinguish "absent" from "can't tell". Any depth
    // counts: even a 1-conf anchor spent our DOGE, so re-broadcasting would
    // double-spend regardless of whether it is deep enough to 'verify' yet.
    //
    // getanchoraction does NOT serve checkpoint anchors only. Its
    // CHECKPOINT_VERSIONS set (indexer db/anchor_sql.js: [0,1,3])
    // carries the v1 ARCHIVE HEADS as well, and an archive head wraps a
    // checkpoint under the SAME (chain, network, block_index, checkpoint_seq)
    // identity it is keyed on, so an UNFILTERED lookup answers with whichever
    // row landed at the higher action_index. Adopting an archive head as this
    // checkpoint's anchor stamps the archive txid, skips the real v0 publish
    // and the reward derived from it, and satisfies the anchor cadence with the
    // wrong artifact on every hub that flushes after the head lands.
    //
    // An archive-head answer is not "absent" either: a real checkpoint anchor
    // can sit BENEATH it at a lower action_index, and calling that absent
    // re-broadcasts and double-spends. So narrow with the RPC's exact-version
    // filter (the same one verifyAnchorOnChain binds) across the checkpoint
    // versions and decide on that, rather than on the unfiltered top row.
    // (The archive path has no such query surface, so it pairs the
    // ambiguous-error defer with its own durable marker,
    // anchor_published_archives, instead of a mined lookup.)
    async findExistingCheckpointAnchor(row, bundleBlock = row.snapshot_block){
        let ix = this.indexers && this.indexers.DOGE;
        if(!ix || !ix.url) throw new Error('no DOGE indexer wired');
        // ANCHOR versions carrying an archive batch (v1 head, v2 continuation
        // chunk) and the ones that really anchor a checkpoint. Mirrors the
        // rejectVersions/{0} split the receiver paths already use. This probe serves
        // the v0 bundle, and the v4 marker bundle from its gate at the bundle's header
        // block: a v3 fold send checks existence through
        // findExistingFoldedBundle instead, and every legacy number is unparseable
        // at/above ANCHOR_ACTIVATION, so asking for one could only ever answer absent.
        const ARCHIVE_VERSIONS    = [1, 2];
        const CHECKPOINT_VERSIONS = markerWireActive(row.network, bundleBlock) ? [0, MARKER_BUNDLE_VERSION] : [0];
        let ask = async (version) => {
            let params = {
                chain: String(row.chain), network: String(row.network),
                block_index: Number(row.block_index), checkpoint_seq: Number(row.checkpoint_seq)
            };
            if(version != null) params.version = Number(version);
            let r = await this.indexerCall('DOGE', 'getanchoraction', params);
            if(!r || r.error) throw new Error('getanchoraction failed: ' + (r && r.error));
            return r;
        };
        // A decoded-invalid row never anchored the checkpoint; treat as absent
        // (our own payloads are built from the quorum row, so this is a peer's
        // malformed tx, not our lost ACK).
        let usable = (r) => !!(r && r.exists && !/^invalid/i.test(String(r.status || '')));
        let res = await ask(null);
        if(!res.exists) return null;
        // An indexer too old to report `version` answers NaN here, which is not an
        // archive version, so it keeps the pre-filter behavior rather than
        // fanning out a lookup it would answer identically.
        if(ARCHIVE_VERSIONS.includes(Number(res.version))){
            for(let v of CHECKPOINT_VERSIONS){
                let r = await ask(v);          // throws (undetermined) exactly as the unfiltered call does
                // FAIL CLOSED against an indexer that ignores the version param: it
                // would answer every one of these with the same archive head, and
                // accepting that is the adoption this whole branch exists to stop.
                // Undetermined (throw), never "absent": a false absent re-broadcasts,
                // and it would also drop broadcastWithRetry's ambiguous-send defer.
                if(r && r.exists && Number(r.version) !== Number(v))
                    throw new Error('getanchoraction ignored the version filter (asked v' + v +
                                    ', answered v' + r.version + '); cannot rule out an existing anchor');
                if(usable(r)) return { exists: true, txid: r.txid || null,
                    version: r.version != null && Number.isFinite(Number(r.version))
                        ? Number(r.version) : null };
            }
            return null;
        }
        if(!usable(res)) return null;
        return { exists: true, txid: res.txid || null,
            version: res.version != null && Number.isFinite(Number(res.version))
                ? Number(res.version) : null };
    },

    // Existence check for a whole BUNDLE (spec §2.4), the failover-race guard on the
    // checkpoint leg. Needs NO new RPC and no new index: it calls the per-section lookup
    // above once per section, on the section's own (chain, network, block_index,
    // checkpoint_seq), which is exactly the key `getanchoraction` already serves.
    //
    // Adopts ONLY when EVERY section resolves to a mined, non-invalid v0 row sharing ONE
    // txid. Anything less is not this bundle: a partial answer would stamp some sections
    // from a transaction that does not carry the others, and a second spend for the
    // missing ones is the correct outcome. THROWS when any section is undetermined (no
    // indexer, unreachable), so _broadcastWithRetry keeps its "absent" vs "can't tell"
    // distinction and never re-broadcasts on an unreadable view.
    //
    // The byte-determinism rule (D5) is what makes this sound in a race: two publishers
    // building the same bundle emit identical bytes, so a section adopted here is the
    // section we would have published.
    async findExistingBundle(sections){
        let txid = null;
        let version;
        const header = Math.max(...(sections || []).map(s => Number(s.snapshot_block)));
        for(let s of sections || []){
            let r = await this.findExistingCheckpointAnchor(s, header);   // throws when undetermined
            if(!(r && r.exists)) return null;                      // one section absent: not this bundle
            let t = r.txid ? String(r.txid).toLowerCase() : null;
            if(!t) return null;                                    // cannot prove one transaction carried the set
            if(txid === null) txid = t;
            else if(txid !== t) return null;                       // sections anchored by DIFFERENT transactions
            if(version === undefined) version = r.version;
            else if(version !== r.version) return null;            // sections must share one anchor version
        }
        return txid ? { exists: true, txid: txid, version: version } : null;
    },

    // CONTENT-ADDRESSED existence check for an ARCHIVE anchor (v1 head + its v2
    // chunks), the archive-path sibling of findExistingCheckpointAnchor above.
    //
    // The archive path publishes BEFORE it records: publishArchive broadcasts the head
    // and every continuation chunk, and only then does backfillBatch stamp the rows. A
    // crash in that window leaves the rows pending. The CRC commits to batch_seq, so a
    // fresh draw cannot reproduce the old content key. The durable intent stores the
    // original key and chunks, allowing restart recovery to query and finish that seq.
    //
    // getarchiveanchor is keyed on what the batch IS instead: the checkpoint identity
    // it wraps plus the batch's own content commitment (batch_crc32 + match_count),
    // which the publisher signs into the v1 canonical and can therefore recompute after
    // the restart. Scoped to OUR DOGE address, so the answer only ever covers spends
    // this publisher made: unscoped, anyone who copied our mined head onto the chain
    // would answer "already published" for a batch whose chunks they never sent, and we
    // would skip our own head and strand the archive.
    //
    // Returns the usable response, or null when this batch is definitively absent.
    // Restart recovery asks for strict rejection details and holds on an answer it
    // cannot safely attach to; the same-round send check retains its legacy fallback.
    async archiveAnchorLookup(cp, round, options){
        const resume = !!(options && options.resume);
        let ix = this.indexers && this.indexers.DOGE;
        if(!ix || !ix.url)    throw new Error('no DOGE indexer wired');
        if(!this.dogeAddress) throw new Error('no DOGE_ADDRESS configured');
        let res = await this.indexerCall('DOGE', 'getarchiveanchor', {
            chain: String(cp.chain), network: String(cp.network),
            block_index: Number(cp.block_index), checkpoint_seq: Number(cp.checkpoint_seq),
            batch_crc32: String(round.crc).toLowerCase(),
            match_count: Number(round.count),
            author: String(this.dogeAddress)
        });
        if(!res || res.error) throw new Error('getarchiveanchor failed: ' + (res && res.error));
        if(!res.exists) return null;
        // A decoded-invalid head anchored nothing, so it is not an archive we can adopt
        // or attach chunks to. Same verdict as the checkpoint path.
        const invalid = /^invalid/i.test(String(res.status || ''));
        if(invalid && !resume) return null;
        // Adopting needs a txid: it is what backfillBatch stamps and what the FINALIZED
        // announcement carries, and a null txid drives the '__partial__' sentinel, which
        // would leave the rows pending and adopt the same txid-less head again every
        // flush (a livelock, not a saving). Treat it as absent and republish instead.
        if(!res.txid){
            if(resume) throw new Error('saved archive head has no resolvable txid');
            logger.warn('StateAnchorPublisher: archive head for batch crc ' + round.crc +
                         ' is on-chain but carries no resolvable txid; treating as absent');
            return null;
        }
        // Chunk geometry must match ours byte-for-byte before we attach to, or adopt,
        // that head: an identical archive split into a different number of chunks (a
        // changed chunk size across the restart) would make our chunk bytes land in
        // slots the head never declared, and the batch would fail reassembly on-chain.
        if(Number(res.total_chunks) !== Number(round.chunks.length)){
            if(resume) throw new Error('saved archive head has different chunk geometry');
            logger.warn('StateAnchorPublisher: archive head for batch crc ' + round.crc + ' declares ' +
                         res.total_chunks + ' chunk(s) but this round built ' + round.chunks.length +
                         '; not adopting (republishing the batch whole)');
            return null;
        }
        // Validate every saved slot before it can suppress a continuation broadcast.
        if(resume && (!Array.isArray(res.chunks_present) ||
           res.chunks_present.some(index => !Number.isSafeInteger(Number(index)) ||
                                      Number(index) < 0 || Number(index) >= round.chunks.length)))
            throw new Error('saved archive head has invalid chunk presence data');
        if(res.match_batch_seq == null){
            if(resume) throw new Error('saved archive head has no batch seq');
            return null;
        }
        // CRC equality across different seqs can only be a collision because batch_seq
        // is serialized inside the hashed body. Never attach chunks to that ambiguity.
        if(Number(res.match_batch_seq) !== Number(round.batchSeq)){
            if(resume) throw new Error('saved archive head batch seq does not match its durable identity');
            return null;
        }
        if(invalid) return Object.assign({}, res, { resume_invalid: true });
        return res;
    },

    // existsCheck for the same-round ARCHIVE HEAD broadcast (v1). The durable resume
    // path calls archiveAnchorLookup directly with the saved original identity.
    async findExistingArchiveAnchor(cp, round){
        let res = await this.archiveAnchorLookup(cp, round);
        if(!res) return null;
        return { exists: true, txid: res.txid || null, archiveAnchor: res };
    },

    // existsCheck for ONE v2 continuation chunk. A crash can land the head and some of
    // its chunks, so per-chunk resolution is what makes the resume cheap: without it the
    // only choices are re-sending every chunk (paying again for the ones that landed) or
    // skipping the batch (stranding it). An absent head answers "chunk absent", which is
    // right in both directions: on a fresh publish the head is still in the mempool and
    // every chunk must go out, and with no head there is nothing for a chunk to attach to.
    async findExistingArchiveChunk(cp, round, chunkIndex, chunkSeq){
        let res = await this.archiveAnchorLookup(cp, round);
        if(!res) return null;
        // Count a slot only under this round's seq. The saved resume record preserves it.
        if(Number(res.match_batch_seq) !== Number(chunkSeq)) return null;
        let present = Array.isArray(res.chunks_present) ? res.chunks_present.map(Number) : [];
        if(!present.includes(Number(chunkIndex))) return null;
        return { exists: true, txid: res.txid || null };
    }

};
