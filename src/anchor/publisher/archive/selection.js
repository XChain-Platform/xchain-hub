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
 * ANCHOR publisher - archive round row selection
 *
 * What a leader gathers before it can build an archive: the pending rows, the
 * wrapper checkpoint, the intent gate, each reward's earn-time source, and the
 * compressed body the round signs over.
 *
 ********************************************************************/

'use strict';

const zlib = require('zlib');
const { ANCHOR_FLAG_DAY_REWARD_TYPES, ARCHIVE_FLAG_DAY_REWARD_TYPE,
        ARCHIVE_MAX_POLICY_ROWS, ARCHIVE_MAX_LIST_ROWS, ARCHIVE_MAX_PRICE_ROUNDS, ARCHIVE_MAX_JSON_BYTES,
        ARCHIVE_MAX_WIRE_B64_BYTES, ARCHIVE_MAX_CHAIN_TXS,
        ARCHIVE_CHAIN_BYTES_BUDGET } = require('../constants.js');
const { capListRows, sortedListRows } = require('./list/list_rows_select.js');
const { priceKeyFold } = require('./unheld_row.js');
const { supersededBySeq } = require('../../checkpoint_engine/superseded_rule.js');
const { getLogger } = require('../../../observability');
const logger = getLogger();
const ARCHIVE_FOLD_SUBDEADLINE_MS = 30000;

module.exports = {

    archiveFoldSubdeadlineMs: ARCHIVE_FOLD_SUBDEADLINE_MS,

    // Archive transport for the anchor_% reward rails. Read this before touching
    // recovery dedup: the "indexer can never re-derive these" invariant is NOT
    // uniformly true any more, and the difference matters because these rows land
    // on the COLLECT-spendable ledger.
    //   - anchor_<CHAIN>/anchor_bundle BELOW the anchor-reward flag-day, and
    //     anchor_archive BELOW the archive-reward flag-day: genuinely hub-pushed.
    //     The chain carries no parse for them, so the archive is their only
    //     recovery transport. The original invariant holds here.
    //   - anchor_<CHAIN>/anchor_bundle AT/ABOVE the anchor-reward flag-day, and
    //     anchor_archive AT/ABOVE the archive-reward flag-day: the indexer DOES
    //     re-derive these on-chain from the v0/v1 XANCPUB publisher attestation
    //     (anchor_reward_derive.js createValidatorReward / reconcileAnchorRewardWinner), crediting
    //     the same frozen ANCHOR_REWARD_AMOUNT / ARCHIVE_REWARD_AMOUNT. The hub still
    //     records the row locally (RewardTracker isDerived path), but this selector
    //     does NOT archive it on a scoped hub: the flag-day exclusion clause in
    //     findArchivableAnchorRewardsBelowFlagDays (applied before the LIMIT) and
    //     dropChainDerivedRewards / isChainDerivedReward keep it out, both read from
    //     the same flag-day constants.
    // That exclusion is the double-credit guard. The only path that still archives a
    // derived row is an unscoped or unknown-network hub: derivedRewardFlagDays()
    // returns null, the unnarrowed findArchivableAnchorRewards runs, and
    // isChainDerivedReward answers false. There, recovery leans on restore and derive
    // both keying on UNIQUE (validator_pubkey, round_number, reward_type), which
    // collapses two copies of the SAME validator's row but does not merge rows
    // recorded under different validator_pubkeys for one round. Weaken the exclusion
    // and derived rows ride the archive again on that dedup alone. Do not treat
    // "archived" as proof of "not re-derivable".
    // (oracle_round/attest_fee rows are indexer-derived and NEVER archived.)
    // Rows are immutable, so batch_seq IS NULL is the only pending test;
    // pre-upgrade rows without a deterministic block_index stay local.
    // ELIGIBILITY BEFORE LIMIT. Derived rows keep batch_seq NULL forever by design, so
    // they stay eligible for the unnarrowed SELECT on every round and their number only grows
    // (each archive publish records another anchor_archive). Filtered after the LIMIT,
    // a maxBatch-sized block of them occupied the page permanently, and an older
    // below-flag-day reward sorted behind them was never examined again: those rows
    // have no chain parse, so the archive is their ONLY recovery transport, and
    // nothing else clears the blockers.
    // The page of archivable reward rows; hands back the query's own promise so the
    // round awaits exactly the read it awaited when this sat inline.
    pendingArchiveRewards(){
        let flagDays = this.derivedRewardFlagDays();
        return flagDays
            ? this.db.findArchivableAnchorRewardsBelowFlagDays(ANCHOR_FLAG_DAY_REWARD_TYPES, flagDays.anchorFlagDay,
                                                                     ARCHIVE_FLAG_DAY_REWARD_TYPE, flagDays.archiveFlagDay,
                                                                     this.maxBatch)
            : this.db.findArchivableAnchorRewards(this.maxBatch);
    },

    // RETAINED, and now redundant on purpose: the SQL narrows the page, this
    // guarantees the invariant for an unscoped hub (empty clause) and for any row the
    // SQL form judged differently. Archiving a derived row was self-feeding: each
    // archive publish records an anchor_archive reward, which the next flush archived
    // alone, one reward-only ANCHOR per restart.
    dropChainDerivedRewards(rewards){
        return (rewards || []).filter(r => !this.isChainDerivedReward(r));
    },

    // The pending price page, read from the common floor once rounds below it were omitted.
    pendingPriceRounds(limit){
        const floor = this.priceArchiveFloor();
        return floor > 0 && this.db.findPriceSnapshotRoundsByBatchSeqFromRound
            ? this.db.findPriceSnapshotRoundsByBatchSeqFromRound(floor, limit)
            : this.db.findPriceSnapshotRoundsByBatchSeq(limit);
    },

    // Every pending archive stream, with sentinel reads for the three protocol caps.
    // Cargo is scoped in SQL to the wrapper network before each LIMIT, matching the
    // co-signer and recovery network checks without letting foreign rows starve a page.
    async gatherArchiveRows(network){
        this.db.archiveQuarantineNetwork = String(network || '');
        await this.reverifyArchiveQuarantine(network);
        if(!this.db.findPriceSnapshotRoundsByBatchSeq || !this.db.findPriceTombstonesByBatchSeq){
            let [matches, calls, rewards] = await Promise.all([
                this.db.findCrossChainMatchesByBatchSeq(network, this.maxBatch),
                this.db.findCrossChainCallsByBatchSeq(network, this.maxBatch),
                this.pendingArchiveRewards()
            ]);
            return this.archiveRows(matches, calls, this.dropChainDerivedRewards(rewards));
        }
        let [matches, calls, rewards, bridges, policies, lists, checkpoints, priceRounds, tombstones] = await Promise.all([
            this.db.findCrossChainMatchesByBatchSeq(network, this.maxBatch),
            this.db.findCrossChainCallsByBatchSeq(network, this.maxBatch),
            this.pendingArchiveRewards(),
            this.db.findBridgeTransfersByBatchSeq(network, this.maxBatch),
            this.db.findPolicySnapshotsByBatchSeq(network, ARCHIVE_MAX_POLICY_ROWS + 1),
            this.db.findListSnapshotsByBatchSeq
                ? this.db.findListSnapshotsByBatchSeq(network, ARCHIVE_MAX_LIST_ROWS + 1)
                : Promise.resolve([]),
            this.db.findStateCheckpointsByBatchSeq(network, this.maxBatch),
            this.pendingPriceRounds(ARCHIVE_MAX_PRICE_ROUNDS + 1),
            this.db.findPriceTombstonesByBatchSeq(this.maxBatch)
        ]);
        rewards = this.dropChainDerivedRewards(rewards);
        checkpoints = this.deferSupersededCheckpoints(checkpoints);
        let cappedLists = capListRows(lists, ARCHIVE_MAX_LIST_ROWS);
        let capped = policies.length > ARCHIVE_MAX_POLICY_ROWS || cappedLists.capped ||
            priceRounds.length > ARCHIVE_MAX_PRICE_ROUNDS;
        policies = policies.slice(0, ARCHIVE_MAX_POLICY_ROWS);
        priceRounds = priceRounds.slice(0, ARCHIVE_MAX_PRICE_ROUNDS).map(r => Number(r.round_number));
        let prices = await this.priceRoundsAboveCommonFloor(
            await this.db.findPriceSnapshotsForArchiveRounds(priceRounds));
        const priceKeys = new Set(prices.map(priceKeyFold));
        tombstones = tombstones.filter(row => !priceKeys.has(priceKeyFold(row)));
        return this.archiveRows(matches, calls, rewards, {
            bridges, policies, lists: cappedLists.rows, checkpoints, prices, tombstones,
            cappedOrTrimmed: capped
        });
    },

    // Recovery refuses an archive that carries a checkpoint beside a superseding marker
    // for it, so a row a marker in the same page supersedes waits unstamped for a later
    // archive, where the marker is already stamped and the row rides alone.
    deferSupersededCheckpoints(checkpoints){
        const page = checkpoints || [];
        return page.filter(row => supersededBySeq(row, page) === null);
    },

    // All row sets normalized to arrays, or null when no stream has archive cargo.
    archiveRows(matches, calls, rewards, quorumRows){
        quorumRows = quorumRows || {};
        let rows = {
            matches: matches || [], calls: calls || [], rewards: rewards || [],
            bridges: this.sortedArchiveRows(quorumRows.bridges, 'transfer_id'),
            policies: this.sortedArchiveRows(quorumRows.policies, 'snapshot_id'),
            lists: sortedListRows(quorumRows.lists),
            checkpoints: this.sortedStateCheckpoints(quorumRows.checkpoints),
            prices: this.sortedPriceSnapshots(quorumRows.prices),
            tombstones: this.sortedPriceTombstones(quorumRows.tombstones),
            cappedOrTrimmed: quorumRows.cappedOrTrimmed === true
        };
        if(this.archiveRowCount(rows) === 0){ this._pendingMatches = 0; return null; }
        return rows;
    },

    archiveRowCount(rows){
        return ['matches', 'calls', 'rewards', 'bridges', 'policies', 'lists', 'checkpoints', 'prices', 'tombstones']
            .reduce((count, key) => count + ((rows[key] || []).length), 0);
    },

    // Build repeatedly because removing a quorum row can also remove its capability set.
    async buildSizedArchive(network, batchSeq, rows, wrapperSnapshotBlock, rewardRows, splitter){
        let archive = await this.buildArchive(network, batchSeq, rows.matches, wrapperSnapshotBlock,
            rows.calls, rewardRows, rows);
        while(true){
            const jsonBytes = Buffer.byteLength(archive.json, 'utf8');
            const wire = this.archiveWire(archive.json, splitter);
            const maxChunks = this.maxArchiveChunks();
            const ratios = [jsonBytes / ARCHIVE_MAX_JSON_BYTES,
                wire.b64.length / ARCHIVE_MAX_WIRE_B64_BYTES,
                wire.chunks.length / maxChunks];
            const jsonOver = jsonBytes > ARCHIVE_MAX_JSON_BYTES;
            const wireOver = wire.b64.length > ARCHIVE_MAX_WIRE_B64_BYTES || wire.chunks.length > maxChunks;
            if(!jsonOver && !wireOver) return archive;
            if(!this.trimTrailingArchiveRows(rows, Math.max(...ratios))){
                if(!jsonOver){
                    logger.warn('StateAnchorPublisher: archive wire exceeds transport budget with only legacy rows; returning it untrimmed');
                    return archive;
                }
                throw new Error('archive JSON exceeds ' + ARCHIVE_MAX_JSON_BYTES + ' bytes after eligible rows were trimmed');
            }
            rows.cappedOrTrimmed = true;
            archive = await this.buildArchive(network, batchSeq, rows.matches, wrapperSnapshotBlock,
                rows.calls, rewardRows, rows);
        }
    },

    maxArchiveChunks(){
        return Math.max(1, Math.min(ARCHIVE_MAX_CHAIN_TXS,
            Math.floor(ARCHIVE_CHAIN_BYTES_BUDGET / (this.chunkMaxBytes + 1000))));
    },

    trimTrailingPriceRounds(rows, removeCount){
        let cut = Math.max(0, rows.prices.length - removeCount);
        if(cut === 0){ rows.prices = []; return; }
        const trailingRound = String(rows.prices[cut].round_number);
        while(cut > 0 && String(rows.prices[cut - 1].round_number) === trailingRound) cut--;
        rows.prices = rows.prices.slice(0, cut);
    },

    trimTrailingArchiveRows(rows, ratio){
        ratio = Math.max(1, Number(ratio) || 1);
        if(rows.prices.length){
            const removeCount = Math.max(1, Math.ceil(rows.prices.length * (1 - 1 / ratio)));
            this.trimTrailingPriceRounds(rows, removeCount);
            return true;
        }
        for(const key of ['policies', 'lists', 'checkpoints', 'bridges', 'tombstones']){
            if(rows[key].length){
                const removeCount = Math.max(1, Math.ceil(rows[key].length * (1 - 1 / ratio)));
                rows[key].splice(rows[key].length - removeCount, removeCount);
                return true;
            }
        }
        return false;
    },

    // The checkpoint wrapper: latest checkpoint (prefer BTC; its height also
    // selects validator sets). Without any checkpoint there is nothing to bind
    // the archive's signatures to, so defer until the checkpoint engine has run.
    // Scoped to this.network when one is configured, so a prior-network
    // leftover row can never become the archive wrapper (same hazard the
    // latch loader defends against); unconfigured-network hubs keep the
    // legacy unscoped selection.
    // Ordered on the CONSENSUS key (checkpoint_seq, then snapshot_block, then
    // block_index), never on `id`. `id` is this hub's AUTO_INCREMENT insertion
    // cursor: every hub writes its own state_checkpoints rows (acceptFinalized on
    // both the leader and follower paths), so id ordering is local insertion order,
    // which MATCH_KEYS already calls "the hub-assigned mirror cursor" and
    // verifyArchiveAgainstLocal deletes before byte-comparing. The selected row
    // feeds archiveElectionKey, which advertises itself as "deterministic +
    // identical on every hub"; keying that on a locally-ordered pick let two hubs
    // elect over different keys for the same batch_seq (divergent rank orders, a
    // stalled or double-published archive round). checkpoint_seq is quorum-agreed
    // and derived from snapshot_block, so it is the same value on every hub.
    latestArchiveWrapperRows(){
        return this.network
            ? this.db.getStateCheckpointByNetwork(this.network)
            : this.db.getLatestStateCheckpoint();
    },

    // Durable at-most-once for the ARCHIVE spend, the twin of the
    // anchor_published_checkpoints gate in publishPendingCheckpoints. A crash
    // between an accepted v1/v2 send and backfillBatch leaves every source row
    // pending. The archive path does read mined state, through getarchiveanchor
    // rather than getanchoraction, but only at the send: publishArchive passes
    // findExistingArchiveAnchor to broadcastWithRetry, and that lookup answers from
    // parsed on-chain actions, so a send still sitting in the DOGE mempool reads as
    // absent. Without this marker the next flush therefore rebuilds the whole batch
    // under a fresh seq and re-pays for the head plus every chunk. Checked here,
    // which is BEFORE any such lookup, before the batch seq is drawn and
    // before the co-signing round burns a quorum, so a held round costs nothing.
    // Bounded by anchorIntentTtlMs: an unbounded marker for a send that never
    // relayed would stall archiving forever.
    // True when a live intent holds this round (the warning names the batch it belongs to).
    archiveRoundIntentHeld(liveIntent, network){
        if(this.anchorIntentHolds(liveIntent)){
            logger.warn('StateAnchorPublisher: archive round for ' + network + ' held: batch ' +
                         liveIntent.batch_seq + ' recorded a broadcast intent at ' + String(liveIntent.intent_at) +
                         (liveIntent.txid ? ' (v1 txid ' + liveIntent.txid + ')' : '') +
                         ' and never finished its bookkeeping; not rebuilding while that intent holds ' +
                         '(saved rounds resolve after ' + this.anchorIntentTtlMs + 'ms, rows stay pending)');
            return true;
        }
        return false;
    },

    // Pin each reward's earn-time source into the archive (resolved via the
    // BTC indexer, block-scoped; every hub gets the same answer, and
    // recovery restores rewards BEFORE the BTC reindex so it cannot resolve
    // them itself). An unresolvable source leaves the row for a later batch
    // rather than archiving a hole.
    async resolveArchiveRewardSources(rewards){
        let rewardRows = [];
        for(let r of rewards){
            let source = this.hub.rewardTracker
                ? await this.hub.rewardTracker.resolveSourceByPubkey(String(r.validator_pubkey), Number(r.block_index))
                : null;
            if(!source){
                logger.warn('StateAnchorPublisher: reward ' + r.reward_type + '/#' + r.round_number +
                             ' source unresolved for ' + String(r.validator_pubkey).substring(0, 12) + '... deferred to a later batch');
                continue;
            }
            rewardRows.push({ row: r, source: source });
        }
        return rewardRows;
    },

    // After source resolution, a round with no matches, no calls, and no
    // RESOLVABLE rewards has nothing to archive. The raw empty-check above
    // counts unresolvable rewards as pending, so without this an unstaked
    // single-validator hub (its own anchor-reward pubkey resolves to no
    // stake source) re-publishes an empty 0/0/0 archive to DOGE every cycle
    // (a live prod fee-burn finding). The unresolvable rows stay pending
    // (batch_seq NULL) for a later batch that can resolve them; recording is
    // deliberately unconditional (every hub holds identical rows for the
    // federation re-derivation invariant), so we suppress the empty PUBLISH,
    // not the record. Real federations are unaffected: a staked publisher's
    // rewards resolve, so rewardRows is non-empty whenever rewards are.
    archiveEmptyAfterResolution(rows, rewardRows){
        let resolvedRows = Object.assign({}, rows, { rewards: rewardRows || [] });
        if(this.archiveRowCount(resolvedRows) === 0){
            this._pendingMatches = 0;
            return true;
        }
        return false;
    },

    // The archive body as it travels: its crc32, the compressed base64url text, and the chunks.
    archiveWire(json, splitter){
        let crc      = this.crc32Hex(json);
        let b64      = zlib.gzipSync(Buffer.from(json, 'utf8'), { level: 9 }).toString('base64url');
        let chunks   = splitter ? splitter(b64) : this.splitChunks(b64);
        return { json, crc, b64, chunks };
    }

};
