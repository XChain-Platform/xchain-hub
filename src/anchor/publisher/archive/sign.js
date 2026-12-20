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
 * ANCHOR publisher - archive co-signing
 *
 * The follower side of an archive round: verify the proposal against our own
 * rows before co-signing, collect the signatures, and refuse a consumed seq.
 *
 ********************************************************************/

'use strict';

const zlib = require('zlib');
const { archiveBodyDigestAdmitted, archiveBodySha256 } = require('./content_binding/body_digest_gate.js');
const ValidatorIdentity = require('../../../validators/identity.js');
const StateCheckpointEngine = require('../../checkpoint_engine.js');
const { resolveQuorumNetwork } = require('../../quorum_network.js');
const swq = require('../../../consensus/stake_weighted_quorum.js');
const { XANC_SIGN, XANCROOT_SIGN } = require('../constants.js');
const { publisherRowRootGateReady } = require('./root/row_root.js');
const { getLogger } = require('../../../observability');
const logger = getLogger();

const SIGN_REQ_REFUSAL_LOG_MS = 60000;

module.exports = {

    // Every follower check of an archive round reads its set here; network is
    // the record's quorum network on which that set is judged.
    async archiveFollowerPubkeys(blockIndex, network, capability = 'oracle_publish'){
        const legacyOverride = Object.prototype.hasOwnProperty.call(this, 'getActiveOraclePublishPubkeys') &&
            !Object.prototype.hasOwnProperty.call(this, 'getArchivePublishPubkeys');
        if(capability === 'archive_publish' && !legacyOverride)
            return this.getArchivePublishPubkeys(blockIndex, network);
        return this.getActiveOraclePublishPubkeys(blockIndex);
    },

    async resolveArchiveElectionBlock(d, sender){
        const electionBlock = Number(d.election_block);
        if(!Number.isFinite(electionBlock)){
            this.noteArchiveSignReqRefusal('election_block_invalid', d, sender);
            return null;
        }
        let myBtc = this.hub.resolveBtcLatestBlock ? await this.hub.resolveBtcLatestBlock() : null;
        myBtc = myBtc == null ? NaN : Number(myBtc);
        if(!Number.isFinite(myBtc)){
            this.noteArchiveSignReqRefusal('own_tip_unresolved', d, sender);
            return null;
        }
        if(Math.abs(myBtc - electionBlock) > this.electionToleranceBlocks){
            this.noteArchiveSignReqRefusal('election_block_out_of_tolerance', d, sender,
                'election_block=' + electionBlock + ' local_tip=' + myBtc);
            return null;
        }
        return electionBlock;
    },

    // Follower: co-sign ONLY an archive that byte-matches our own DB state.
    async handleSignReq(envelope){
        let d = envelope.data;
        if(!this.identity) return this.noteArchiveSignReqRefusal('signer_unavailable', d);
        if(!d) return this.noteArchiveSignReqRefusal('request_data_missing', d);
        if(!d.checkpoint) return this.noteArchiveSignReqRefusal('checkpoint_missing', d);
        let myPubkey = this.identity.getPubkeyHex().toLowerCase();
        let sender   = String(d.sig_pubkey || '').toLowerCase();
        if(sender === myPubkey) return this.noteArchiveSignReqRefusal('self_request', d, sender);

        let cp = d.checkpoint;
        if(await publisherRowRootGateReady(this, cp))
            return this.noteArchiveSignReqRefusal('legacy_form_after_root_gate', d, sender);
        // The publisher is elected by the CURRENT BTC block (not the checkpoint's
        // possibly hours-old snapshot_block). The REQ carries its election block;
        // we verify the SENDER's rank against it, bounded to our own view of the
        // BTC tip (anti-spam; the security property is the DB byte-match below).
        const electionBlock = await this.resolveArchiveElectionBlock(d, sender);
        if(electionBlock === null) return;
        let cpNet = resolveQuorumNetwork(cp, this.network);
        let electionPubkeys = await this.archiveFollowerPubkeys(electionBlock, cpNet, 'archive_publish');
        if(!electionPubkeys.includes(sender)) return this.noteArchiveSignReqRefusal('sender_not_elected_or_unlocked', d, sender);
        let canonical = this.verifiedArchiveCanonical(d, cp, sender);
        if(canonical === null) return this.noteArchiveSignReqRefusal('sender_signature_invalid', d, sender);
        // Decode only after authenticating an election-set member. A valid body supplies
        // the content anchor; a missing body retains the wrapper-only admission path long
        // enough to bind the authenticated leader before the co-sign checks reject it.
        let archive = this.decodeArchiveProposal(d);
        if(!this.archiveSenderUnlocked(electionPubkeys, cp, sender, electionBlock, archive))
            return this.noteArchiveSignReqRefusal('sender_not_elected_or_unlocked', d, sender);
        let myNextSeq = await this.getNextBatchSeq();
        if(this.refusedStaleArchiveSeq(d, sender, myNextSeq))
            return this.noteArchiveSignReqRefusal('batch_seq_stale', d, sender,
                'local_next_seq=' + myNextSeq);
        this.bindObservedArchiveLeader(d, sender, cp, electionPubkeys);
        // MY co-sign eligibility, by contrast, is gated on the snapshot_block
        // SIGNING set: the indexer + recovery only count a wrapper signature whose
        // signer holds the gated archive capability AT snapshot_block, so a follower
        // present only in the current election set would contribute a signature that
        // is dropped on-chain and could drag an otherwise-valid archive below quorum.
        let signingPubkeys = await this.archiveFollowerPubkeys(Number(cp.snapshot_block), cpNet, 'archive_publish');
        if(!signingPubkeys.includes(myPubkey)) return this.noteArchiveSignReqRefusal('signer_not_in_snapshot_set', d, sender);

        // 1. The checkpoint wrapper must equal OUR state_checkpoints row (latest
        // seq for the height; a reorg-superseded row never co-signs an archive).
        let local = await this.db.getStateCheckpointByChainAndNetwork(cp.chain, cp.network, Number(cp.block_index));
        let mine = this.ownArchiveWrapper(local, cp);
        if(!mine) return this.noteArchiveSignReqRefusal('local_checkpoint_mismatch', d, sender);

        // 2. The archive must decompress, CRC-match, and byte-match our own rows.
        if(!archive) return this.noteArchiveSignReqRefusal('archive_invalid', d, sender);
        // Wrapper block and network come from OUR OWN row (`mine`), never the archive body.
        // They select the capability groups and quorum rules recovery will apply, and
        // `mine` is byte-matched to the wire checkpoint above.
        const legacyVerifyOverride = Object.prototype.hasOwnProperty.call(this, 'verifyArchiveAgainstLocal') &&
            !Object.prototype.hasOwnProperty.call(this, 'verifyArchiveRows');
        const verdict = !legacyVerifyOverride && this.verifyArchiveRows
            ? await this.verifyArchiveRows(archive, Number(mine.snapshot_block), mine.network)
            : { ok: await this.verifyArchiveAgainstLocal(archive, Number(mine.snapshot_block), mine.network), refused: [] };
        if(!verdict.ok){
            if(verdict.refused.length) this.broadcastArchiveRowRefusal(Number(d.batch_seq), verdict.refused);
            return this.noteArchiveSignReqRefusal('archive_diverges_from_local', d, sender,
                verdict.refused.length ? 'refused_rows=' + verdict.refused.length : null);
        }
        await this.coSignArchive(d, sender, archive, canonical, myPubkey);
    },

    // Every follower refusal is readable without letting a repeated bad request flood
    // the log. The reason set is fixed by handleSignReq, so this per-reason map stays
    // bounded while preserving one independently throttled diagnostic for each guard.
    noteArchiveSignReqRefusal(reason, d, sender, detail){
        let loggedAt = this.archiveSignReqRefusalLoggedAt;
        if(!(loggedAt instanceof Map)) loggedAt = this.archiveSignReqRefusalLoggedAt = new Map();
        const now = Date.now();
        const last = loggedAt.get(reason);
        if(last !== undefined && now - last < SIGN_REQ_REFUSAL_LOG_MS) return;
        loggedAt.set(reason, now);

        const batchSeq = d && d.batch_seq !== undefined && d.batch_seq !== null
            ? String(d.batch_seq).slice(0, 32) : 'unknown';
        let claimedSender = sender || (d && d.sig_pubkey);
        claimedSender = claimedSender ? String(claimedSender).toLowerCase().slice(0, 128) : 'unknown';
        logger.warn('StateAnchorPublisher: declining archive SIGN_REQ reason=' + reason +
            ' batch_seq=' + batchSeq + ' sender=' + claimedSender + (detail ? ' ' + detail : ''));
    },

    // Fail CLOSED on an unresolved election set, the same way the LEADER does
    // at the identical condition (startArchiveRound: "empty oracle_publish set,
    // deferring round (fail closed)") and the same way handleFinalized and
    // handleBundleDone already do. The old fall-through skipped BOTH the rank ladder and
    // every membership tie to the federation, so during an unresolved window a
    // NON-MEMBER could solicit co-signatures from the historical wrapper set and
    // assemble a duplicate v1 under a batch_seq of its own choosing: honest CONTENT
    // (the DB byte-match still holds) but real DOGE burned twice, and two archives
    // able to claim one seq, which is what the ladder exists to serialize.
    // The liveness the asymmetry protected is nearly nil: the snapshot_block
    // signing-set gate in handleSignReq already returns on an empty answer from THIS
    // SAME resolver, so an indexer outage that empties the election set almost always
    // empties the signing set too and this hub was not going to co-sign either way.
    // The residual case (electionBlock unresolvable while snapshot_block is cached)
    // costs one co-signature on one round, which the round timeout re-runs.
    archiveSenderUnlocked(electionPubkeys, cp, sender, electionBlock, archive){
        if(electionPubkeys.length === 0) return false;
        {
            // Same content-anchored key + failover ladder the leader used. The archive
            // CRC in the verified canonical binds the block from which this is derived.
            // The wire batch_seq does not reach the key, so a verifier whose own batch
            // numbering drifted still derives the identical order.
            // Accept any sender whose rank has unlocked, not just rank 0, or a
            // signer-less rank-0 hub stalls archiving federation-wide.
            // Runs for a single-member set too, so the
            // sole elected leader cannot be impersonated by a non-member.
            const decision = this.archiveElectionDecision(
                cp, archive, electionPubkeys, sender, electionBlock);
            if(!decision.unlocked) return false;                            // not unlocked on the failover ladder
        }
        return true;
    },

    // AUTHENTICATE THE PROPOSER BEFORE BINDING ANYTHING TO IT. Everything handleSignReq
    // checked before this is derived from the wire: `sender` is the application-level
    // d.sig_pubkey, NOT the envelope key PeerManager authenticated (that one binds
    // only the relayer), and the rank ladder is keyed on the wire checkpoint, so any
    // federation member can put another member's pubkey here and unlock a rank by
    // choosing cp/batch_seq. The proposer's signature over the archive canonical is
    // the one thing only the real leader can produce, so it gates the record: without
    // it, a member could poison _observedArchiveCheckpoints for a future batch_seq
    // (first observation wins, so the genuine round then resolves no local row and
    // never co-signs) or flood past _observedArchiveLeadersCap and evict the
    // in-flight entries every legitimate XANC_FINALIZED is authenticated against.
    // The canonical is built from wire fields already in hand, so verifying here
    // costs no extra state and no liveness.
    // Hands back the canonical the proposer signed, or null when its signature fails.
    verifiedArchiveCanonical(d, cp, sender){
        if(!archiveBodyDigestAdmitted(d, cp)) return null;
        let canonical = this.archiveCanonical(cp, Number(d.batch_seq), Number(d.match_count),
                                               String(d.batch_crc32), Number(d.total_chunks), d.body_sha256);
        if(!ValidatorIdentity.verify(canonical, String(d.sig || ''), sender)) return null;
        return canonical;
    },

    // Stale-seq convergence, the receiving half. The election key no longer carries a batch_seq, so
    // a proposer whose seq is stale now reaches us as a correctly-elected leader
    // asking us to co-sign a seq we already hold as CONSUMED (its rows are archived
    // in our tables; the proposer missed that back-fill). Co-signing would put a
    // second v1 head on DOGE under a number that is already taken, which corrupts
    // chunk reassembly for both batches. Refuse, and say so on the wire so the
    // proposer can converge instead of re-proposing the same stale seq every flush.
    //
    // Placed BEFORE recordObservedArchiveLeader on purpose: recording it would
    // authorize this leader's FINALIZED to stamp our rows under the stale seq.
    // Refusing costs no liveness - the proposer re-derives above our seq and comes
    // back - and a hub that is genuinely BEHIND (its next seq is at or below the
    // proposal) never takes this branch.
    // True when the refusal went out, so handleSignReq stops there.
    refusedStaleArchiveSeq(d, sender, myNextSeq){
        if(Number(d.batch_seq) < myNextSeq){
            let consumed = myNextSeq - 1;
            this.broadcastSeqRefusal(Number(d.batch_seq), consumed);
            return true;
        }
        return false;
    },

    // The sender has validated as the (rank-unlocked) elected archive leader
    // for this batch_seq at election_block. Bind it locally BEFORE the
    // snapshot-set co-sign check in handleSignReq, so an election-set member that will
    // NOT co-sign (present only at election_block, not at snapshot_block) can
    // still authenticate this leader's later XANC_FINALIZED and back-fill.
    // Deliberately still ahead of the local state_checkpoints byte-match there: a
    // hub lagging on the wrapper checkpoint must keep recording the leader, or it
    // abstains from the back-fill and the rows re-archive under a fresh seq.
    bindObservedArchiveLeader(d, sender, cp, electionPubkeys){
        if(electionPubkeys.includes(sender)){
            this.recordObservedArchiveLeader(Number(d.batch_seq), sender, cp);
            const signed = {
                cp, batchCrc32: d.batch_crc32,
                matchCount: d.match_count, totalChunks: d.total_chunks
            };
            this.recordObservedV1ArchiveKey(Number(d.batch_seq), sender, signed);
            this.recordObservedBackfillArchiveKey(Number(d.batch_seq), sender, signed);
        }
    },

    // Our own row for the archive's wrapper checkpoint, or null when we hold none or it
    // names a different checkpoint.
    ownArchiveWrapper(local, cp){
        if(!local || local.length === 0) return null;
        let mine = this.cpFromRow(local[0]);
        // Rootless compare, deliberately: archiveCanonical nests
        // rawCanonicalCheckpoint by construction and cpFromRow omits the SPV root
        // fields, so this guard binds identity fields only. Pinning to
        // rawCanonicalCheckpoint keeps it immune to the presence-gated root suffix.
        if(StateCheckpointEngine.rawCanonicalCheckpoint(mine) !== StateCheckpointEngine.rawCanonicalCheckpoint(cp)) return null;
        return mine;
    },

    // The proposed archive body, or null when it does not decompress, CRC-match, parse, or
    // carry the announced match count.
    decodeArchiveProposal(d){
        let json;
        // Bounded decompress: the archive is attacker-supplied bytes decompressed
        // BEFORE any CRC/quorum check, so an unbounded gunzip is a gzip-bomb DoS.
        // Mirror the committed indexer cap (actions/anchor/index.js archiveCrc / recovery.js, 16 MiB).
        try { json = zlib.gunzipSync(Buffer.from(String(d.archive_b64), 'base64url'), { maxOutputLength: 16 * 1024 * 1024 }).toString('utf8'); }
        catch(e){ return null; }
        if(this.crc32Hex(json) !== String(d.batch_crc32)) return null;
        if(d.body_sha256 != null && d.body_sha256 !== archiveBodySha256(json)) return null;
        let archive;
        try { archive = JSON.parse(json); } catch(e){ return null; }
        if(!archive || !Array.isArray(archive.matches) || archive.matches.length !== Number(d.match_count)) return null;
        return archive;
    },

    // The body byte-matches our own rows, so its membership is the authority on which
    // rows this batch may later mark archived. Record it BEFORE co-signing: the
    // signature about to go out is part of what carries this exact archive to DOGE,
    // and the FINALIZED that closes the round is checked against it.
    async coSignArchive(d, sender, archive, canonical, myPubkey){
        this.recordObservedArchiveContent(Number(d.batch_seq), sender, archive);
        if(!(await this.claimArchiveWrapperSlot(canonical))) return;

        this.peerManager.broadcast(XANC_SIGN, {
            batch_seq: Number(d.batch_seq), sig_pubkey: myPubkey, sig: this.identity.sign(canonical)
        });
    },

    // Answer a SIGN_REQ we refuse on stale-seq grounds. Deliberately rides the EXISTING
    // XANC_SIGN message as optional fields (`consumed_seq` + `refusal_sig`, with `sig`
    // empty) rather than introducing a new p2p type: an un-upgraded leader runs this
    // through handleSign's `ValidatorIdentity.verify(round.canonical, '')`, which is
    // false, so it drops the message exactly as it drops any other unusable co-signature.
    // A signed refusal removes that member from the reachable signing set. It ends the
    // round only once the remaining count or stake can no longer meet quorum.
    broadcastSeqRefusal(batchSeq, consumedSeq){
        if(!this.peerManager || !this.identity) return;
        this.peerManager.broadcast(XANC_SIGN, {
            batch_seq: Number(batchSeq),
            sig_pubkey: this.identity.getPubkeyHex().toLowerCase(),
            sig: '',
            consumed_seq: Number(consumedSeq),
            refusal_sig: this.identity.sign(this.seqRefusalCanonical(Number(batchSeq), Number(consumedSeq)))
        });
    },

    // A root-form refusal rides the root co-sign reply type and names its row root.
    broadcastArchiveRowRefusal(batchSeq, refused, root){
        if(!this.peerManager || !this.identity) return;
        const rows = this.normalizedRefusedRows(refused);
        if(rows.length === 0) return;
        const rowRoot = root ? String(root) : null;
        this.peerManager.broadcast(rowRoot ? XANCROOT_SIGN : XANC_SIGN, {
            batch_seq: Number(batchSeq),
            sig_pubkey: this.identity.getPubkeyHex().toLowerCase(),
            sig: '',
            refused_rows: rows,
            ...(rowRoot ? { row_root: rowRoot } : {}),
            refusal_sig: this.identity.sign(this.archiveRowRefusalCanonical(Number(batchSeq), rows, rowRoot))
        });
    },

    // Ends a round that a signed row refusal made unreachable. A root-form round settles its
    // pending result so the bundle carries on without the archive; the legacy round is
    // simply dropped.
    endRefusedArchiveRound(round){
        this._leaderRetryDue = true;
        if(Number(round.form) === 2){
            this.finishFoldArchiveRound(round, null);
            return;
        }
        round.done = true;
        if(round.timer){ clearTimeout(round.timer); round.timer = null; }
        if(this._archiveRound === round) this._archiveRound = null;
    },

    async recordArchiveRowRefusal(round, pubkey, refused){
        if(!(round.rowRefusals instanceof Map)) round.rowRefusals = new Map();
        const all = round.validators.map(v => v.pubkey);
        const reachable = pubkeys => round.weighted
            ? swq.meetsStakeThreshold(round.validators, pubkeys)
            : (Number.isSafeInteger(round.quorum) && pubkeys.length >= round.quorum);
        for(const row of refused){
            const id = row.kind + '\0' + row.key;
            if(!round.rowRefusals.has(id)) round.rowRefusals.set(id, new Set());
            round.rowRefusals.get(id).add(pubkey);
            const possible = all.filter(key => !round.rowRefusals.get(id).has(key) || round.signatures.has(key));
            if(reachable(possible)) continue;
            const source = (round.archiveBody && round.archiveBody[row.kind] || [])
                .find(candidate => this.archiveRowKey(row.kind, candidate) === row.key);
            await this.quarantineArchiveRows(round.cp.network, [{ ...row, row: source || {} }]);
            this.endRefusedArchiveRound(round);
            logger.warn('StateAnchorPublisher: archive row refusal made quorum unreachable for kind=' +
                row.kind + ' key=' + row.key + '; quarantined and abandoned batch ' + round.batchSeq);
            return;
        }
    },

    recordArchiveSeqRefusal(round, pubkey, consumedSeq){
        if(!(round.refusals instanceof Map)) round.refusals = new Map();
        if(round.refusals.has(pubkey)) return;
        round.refusals.set(pubkey, consumedSeq);
        logger.warn('StateAnchorPublisher: archive round (batch ' + round.batchSeq + ') recorded refusal from ' +
                    pubkey.substring(0, 12) + '..., which holds batch seq ' + consumedSeq + ' as consumed');

        let signatures = round.signatures instanceof Map ? round.signatures : new Map();
        let all = Array.isArray(round.validators) ? round.validators.map(v => v.pubkey) : [];
        let reachable = pubkeys => round.weighted
            ? swq.meetsStakeThreshold(round.validators, pubkeys)
            : (Number.isSafeInteger(round.quorum) && pubkeys.length >= round.quorum);
        if(!reachable(all)) return;
        let possible = all.filter(key => !round.refusals.has(key) || signatures.has(key));
        if(reachable(possible)) return;

        let counted = all.filter(key => round.refusals.has(key) && !signatures.has(key));
        let floor = Math.min(...counted.map(key => round.refusals.get(key)));
        logger.warn('StateAnchorPublisher: archive round (batch ' + round.batchSeq + ') has ' + counted.length +
                    ' signing-set refusal(s), so quorum is unreachable; abandoning above consumed seq ' + floor);
        this.noteConsumedBatchSeq(floor, 'blocking co-sign refusals from ' + counted.length + ' signing-set members',
                                  'archive-refusal-quorum');
        round.done = true;
        if(round.timer){ clearTimeout(round.timer); round.timer = null; }
        if(this._archiveRound === round) this._archiveRound = null;
    },

    async handleSign(envelope){
        let d = envelope.data;
        let round = this._archiveRound;
        if(!round || round.done || Number(d.batch_seq) !== round.batchSeq) return;
        let pubkey = String(d.sig_pubkey || '').toLowerCase();
        if(Array.isArray(d.refused_rows)){
            if(!round.validators.some(v => v.pubkey === pubkey)) return;
            const rows = this.normalizedRefusedRows(d.refused_rows);
            if(rows.length === 0) return;
            if(!ValidatorIdentity.verify(this.archiveRowRefusalCanonical(round.batchSeq, rows),
                                         String(d.refusal_sig || ''), pubkey)) return;
            await this.recordArchiveRowRefusal(round, pubkey, rows);
            return;
        }
        // Accept only signed refusals from archive publishers elected for this round.
        // A distinct signing-set refusal counts against quorum reachability.
        if(d.consumed_seq !== undefined && d.consumed_seq !== null){
            if(Number(d.consumed_seq) < round.batchSeq) return;
            let electionPubkeys = await this.archiveFollowerPubkeys(
                round.electionBlock, resolveQuorumNetwork(round.cp, this.network),
                'archive_publish');
            if(!electionPubkeys.includes(pubkey)) return;
            if(!ValidatorIdentity.verify(this.seqRefusalCanonical(round.batchSeq, Number(d.consumed_seq)),
                                         String(d.refusal_sig || ''), pubkey)) return;
            this.recordArchiveSeqRefusal(round, pubkey, Number(d.consumed_seq));
            return;
        }
        if(!round.validators.some(v => v.pubkey === pubkey)) return;
        if(!ValidatorIdentity.verify(round.canonical, String(d.sig || ''), pubkey)) return;
        round.signatures.set(pubkey, String(d.sig));
        await this.checkArchiveQuorum();
    },

    async checkArchiveQuorum(){
        let round = this._archiveRound;
        if(!round || round.done) return;
        // STAKE_WEIGHTED_QUORUM: fire on distinct-source signer stake > 2/3 of the
        // snapshot when weighted, else legacy signature count. Matches the indexer
        // quorum.js / recovery verdict so the publisher never dequeues a batch the
        // chain then rejects (or stalls a stake-met-but-count-short batch).
        let met = round.weighted
            ? swq.meetsStakeThreshold(round.validators, round.signatures.keys())
            : (round.signatures.size >= round.quorum);
        if(!met) return;
        round.done = true;
        if(round.timer){ clearTimeout(round.timer); round.timer = null; }
        // Hand the guard over BEFORE releasing _archiveRound, so no window exists in
        // which neither field is set. This runs from handleSign, outside flush()'s
        // mutex, and the publish below awaits a peer round wide enough for several
        // flush ticks to fire inside it.
        this._archivePublishing = round;
        this._archiveRound = null;
        // Same rule as the single-node path: a round held by a surviving broadcast
        // intent published nothing, so the pending counter stays as it was.
        let result;
        try {
            result = await this.publishArchive(round);
        } finally {
            this._archivePublishing = null;
        }
        if(result !== 'intent_held') this._pendingMatches = 0;
    }

};
