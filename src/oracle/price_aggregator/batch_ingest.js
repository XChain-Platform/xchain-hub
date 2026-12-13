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
 * XChain Hub - Price Aggregator: PRICE batch ingest
 *
 * Receives ONE quorum signature set over a WINDOW of rounds: verifies the set
 * once against the batch canonical, stores each round that is not already
 * finalized here, and stamps the landing clock on the ones that are.
 *
 ********************************************************************/

const { validateBatchWindow, validateBatchAnchors, validateBatchRounds,
        refuseUnanchoredOrStraddlingBatch, validateBatchSigs } = require('./batch_validation.js');
const { verifyBatchQuorum } = require('./batch_verification.js');
const { parsePushGeneration } = require('./single_validation.js');
const { storedRoundRows } = require('./stored_round_rows.js');
const { hasProducerProvenance } = require('../../peers/hub_db/price_round_groups.js');
const { admitsBatchStamp } = require('../price_batch_stamp_admission.js');
const nodeUtil = require('node:util');
const { getLogger } = require('../../observability');
const logger = getLogger();

// Source-chain reorg fence (item 5308 / HUB-RETRACT-4), same as the v0 path: a
// batch push that arrives after its source action was rolled back and retracted
// carries the pre-reorg generation and is dropped; the re-published canonical
// batch carries a higher one. Checked before any verification work.
function batchFenceInputs(batchData) {
    let sourceActionIndex = batchData.action_index === undefined || batchData.action_index === null
        ? null : batchData.action_index;
    const parsedGeneration = parsePushGeneration(batchData.push_generation);
    if (parsedGeneration.reason) return parsedGeneration;
    let pushGeneration = parsedGeneration.value;
    let batchActionIndex = parseInt(sourceActionIndex);
    return { sourceActionIndex, pushGeneration, batchActionIndex };
}

// Read every candidate round with one bulk query. Repair may supply the result
// from its pass-wide presence read so the verified ingest adds no second read.
async function batchPresenceRows(rounds, supplied) {
    if (Array.isArray(supplied)) return supplied;
    let numbers = rounds.map(r => r.round);
    let rows = await this.db.findPriceSnapshotRowsForRounds(numbers);
    return Array.isArray(rows) ? rows : [];
}

function rowsByRound(rows) {
    let grouped = new Map();
    for (let row of (Array.isArray(rows) ? rows : [])) {
        let round = Number(row && row.round_number);
        if (!Number.isSafeInteger(round)) continue;
        if (!grouped.has(round)) grouped.set(round, []);
        grouped.get(round).push(row);
    }
    return grouped;
}

// ONE multi-row INSERT PER ROUND, not one for the whole batch: a single
// statement is the atomicity tool, with no db.withTransaction needed,
// and the unit that must never be observed torn is the round (a
// getfeequote reader must not see some pairs of round N beside others of
// round N-1). Across rounds a partial batch is fine, because each stored
// round is independently complete and the rest arrive on the next attempt.
//
// A batch that stamps no landing clock (head.admitsStamp false) writes 0 and
// leaves the clock a duplicate row already holds.
function batchRoundInsert(r, sourceChain, head, verified, fence, createdAt, admitCols) {
    if (head.admitsStamp === false) {
        return this.db.setUnlandedBatchPriceSnapshotRound(r.round, r.pairs, head.referenceBlock, sourceChain || null,
            r.timestamp, verified.validatorCount, verified.proofJson, fence.sourceActionIndex, fence.pushGeneration,
            createdAt, admitCols);
    }
    return this.db.setBatchPriceSnapshotRound(r.round, r.pairs, head.referenceBlock, sourceChain || null, r.timestamp,
        verified.validatorCount, verified.proofJson, fence.sourceActionIndex, fence.pushGeneration, head.blockTime,
        createdAt, admitCols);
}

// A duplicate round whose stored row is the ORPHANED landing of this same batch: the
// source chain rolled the batch back and re-mined it, and the re-push reached the hub
// before (or while) the retraction for the rolled-back action ran. Deduping it would
// leave the row on its pre-reorg generation, so the generation-fenced retraction
// delete then removes the only row the canonical batch has, and nothing re-pushes a
// batch that already landed.
//
// The test is one-directional: a batch row from the same source chain, at a LOWER
// push generation, whose action index is at or ABOVE this push's. A source chain's
// action counter only moves backwards through a rollback, so that combination means
// the stored row's action was rolled back. An overlapping batch from a later window
// (D25) always carries a higher action index and keeps the plain dedupe, so a round
// an untouched earlier batch still carries is never re-attributed to a newer one.
// Self-finalized rows (no action index, bare-array proof) never match.
async function orphanedBatchLandingOf(sourceChain, rows, fence) {
    if (!sourceChain || !Number.isFinite(fence.batchActionIndex)) return false;
    if (!Array.isArray(rows)) return false;
    for (let row of rows) {
        if (!row || row.status === 'skipped' || row.source_chain !== sourceChain) continue;
        if (typeof row.consensus_proof !== 'string' || !row.consensus_proof.startsWith('{"batch":')) continue;
        let gen = Number(row.push_generation);
        let action = Number(row.source_action_index);
        if (row.source_action_index === null || row.source_action_index === undefined) continue;
        if (Number.isFinite(gen) && Number.isFinite(action) &&
            gen < fence.pushGeneration && action >= fence.batchActionIndex) return true;
    }
    return false;
}

// Re-store a re-landed round from the canonical batch through the same per-round
// upsert, which moves its action index, generation, landing block and proof onto the
// canonical landing, so the generation fence of the late retraction spares it. Emits
// what the hub now HOLDS (the upsert keeps the earlier landing clock), re-read rather
// than built, so a mirror never receives a value this hub does not store.
//
// A pair this hub finalized itself keeps its row even after a local dispute: the retraction never
// deletes it, so there is nothing to move, and the upsert would replace its signed BTC anchor and
// proof with the batch landing. The round is decided per round but its pairs can differ in origin.
async function restoreRelandedBatchRound(r, sourceChain, head, verified, fence, createdAt, existing) {
    let admitCols = this.admission.admitBlocksToColumns(r.admitBlocks === undefined ? null : r.admitBlocks);
    let selfFinalized = new Set((existing || []).filter(hasProducerProvenance).map(row => row.coin_pair));
    let pairs = r.pairs.filter(p => !selfFinalized.has(p.pair));
    if (pairs.length > 0)
        await batchRoundInsert.call(this, Object.assign({}, r, { pairs }), sourceChain, head, verified, fence, createdAt, admitCols);
    let rows = await this.db.findPriceSnapshotsForRound(r.round);
    for (let row of (Array.isArray(rows) ? rows : [])) {
        if (row && row.status !== 'skipped') {
            this.emit('row:inserted', { table: 'price_snapshots', row: row, origin: 'chain-ingest' });
        }
    }
    logger.warn('PriceAggregator: round ' + r.round + ' re-landed from ' + sourceChain + ' at action ' +
        fence.sourceActionIndex + ' generation ' + fence.pushGeneration +
        '; its rolled-back batch row is moved onto the canonical landing');
}

async function fillMissingBatchPairs(r, sourceChain, head, verified, fence, createdAt, existing) {
    if (!existing.some(row => row && typeof row.coin_pair === 'string')) return false;
    const held = new Set(existing.map(row => row.coin_pair));
    const pairs = r.pairs.filter(pair => !held.has(pair.pair));
    if (pairs.length === 0) return false;
    const admitCols = this.admission.admitBlocksToColumns(r.admitBlocks === undefined ? null : r.admitBlocks);
    await batchRoundInsert.call(this, Object.assign({}, r, { pairs }), sourceChain, head,
        verified, fence, createdAt, admitCols);
    const filled = new Set(pairs.map(pair => pair.pair));
    const rows = await this.db.findPriceSnapshotsForRound(r.round);
    for (const row of (Array.isArray(rows) ? rows : [])) {
        if (row && row.status !== 'skipped' && filled.has(row.coin_pair))
            this.emit('row:inserted', { table: 'price_snapshots', row, origin: 'chain-ingest' });
    }
    logger.info('PriceAggregator: filled round ' + r.round + ' with missing pairs ' + [...filled].join(', '));
    // The earliest landing clock the round's other pairs hold, 0 when none.
    const clocks = (Array.isArray(rows) ? rows : []).filter(row => row && !filled.has(row.coin_pair))
        .map(row => Number(row.batch_block_time)).filter(t => Number.isSafeInteger(t) && t > 0);
    return { heldClock: clocks.length > 0 ? Math.min(...clocks) : 0 };
}

// Stamp the batch's landing clock on a held round. A batch that stamps none writes only
// `heldClock`, the clock the round already holds, so pairs it filled match their siblings.
async function stampHeldRound(round, head, heldClock) {
    if (head.admitsStamp === false) return heldClock > 0 ? this.stampBatchLanding(round, heldClock) : 0;
    return this.stampBatchLanding(round, head.blockTime);
}

async function emitStoredBatchRows(r) {
    const storedRows = await storedRoundRows.call(this, r.round, r.pairs);
    for (const row of storedRows)
        this.emit('row:inserted', { table: 'price_snapshots', row, origin: 'chain-ingest' });
}

async function handleDuplicateBatchRound(sourceChain, r, head, verified, fence, createdAt,
                                         existing, targetRounds, fillRounds) {
    if (existing.length === 0) return false;
    // Repair validates the whole signed batch but only mutates rounds its one
    // bulk presence read selected. A present target was retained across a late
    // retraction and must move onto the active batch just like a same-position
    // re-land, including its action index, generation, proof and landing clock.
    const target = targetRounds && targetRounds.has(r.round);
    const fill = fillRounds && fillRounds.has(r.round);
    if (targetRounds && !target && !fill) return 'duplicate';
    try {
        let relanded = !!target ||
            await orphanedBatchLandingOf.call(this, sourceChain, existing, fence);
        let filled = false;
        if (relanded)
            await restoreRelandedBatchRound.call(this, r, sourceChain, head, verified, fence, createdAt, existing);
        else if ((filled = await fillMissingBatchPairs.call(this, r, sourceChain, head, verified, fence, createdAt, existing))) {
            await stampHeldRound.call(this, r.round, head, filled.heldClock);
            return 'stored';
        }
    } catch (err) {
        logger.error(nodeUtil.format('PriceAggregator: could not update duplicate round ' + r.round + ':', err));
        return 'error';
    }
    // The batch is how the round reached the chain even when this hub finalized
    // it first, so stamp the landing clock on every ordinary duplicate.
    await stampHeldRound.call(this, r.round, head);
    return 'duplicate';
}

// Store every round of a verified batch that is not already finalized here, and
// stamp the landing clock on the ones that are. Async because the dedupe read, the
// insert and the stamp are its own awaits, in the order the single pass made them;
// the caller only logs and returns after it.
async function storeBatchRounds(sourceChain, head, rounds, verified, fence, options) {
    let createdAt = new Date();
    let stored = 0, duplicates = 0;
    let grouped = rowsByRound(await batchPresenceRows.call(this, rounds, options && options.existingRows));
    let targetRounds = options && options.targetRounds instanceof Set ? options.targetRounds : null;
    let fillRounds = options && options.fillRounds instanceof Set ? options.fillRounds : null;
    for (let r of rounds) {
        let existing = (grouped.get(r.round) || []).filter(row => row && row.status !== 'skipped');
        const duplicate = await handleDuplicateBatchRound.call(this, sourceChain, r, head, verified, fence,
            createdAt, existing, targetRounds, fillRounds);
        if (duplicate === 'error') {
            return { accepted: false, stored, duplicates,
                rejected: rounds.length - stored - duplicates, reason: 'db error' };
        }
        if (duplicate === 'stored') {
            stored++;
            continue;
        }
        if (duplicate === 'duplicate') {
            duplicates++;
            continue;
        }

        if (targetRounds && !targetRounds.has(r.round)) {
            duplicates++;
            continue;
        }

        let admitCols = this.admission.admitBlocksToColumns(r.admitBlocks === undefined ? null : r.admitBlocks);
        try {
            await batchRoundInsert.call(this, r, sourceChain, head, verified, fence, createdAt, admitCols);
        } catch (err) {
            logger.error(nodeUtil.format('PriceAggregator: error inserting batch round ' + r.round + ':', err));
            return {
                accepted: false, stored, duplicates,
                rejected: rounds.length - stored - duplicates,
                reason: 'db error'
            };
        }
        await emitStoredBatchRows.call(this, r);
        stored++;

        // Diagnostics only, and guarded: the round is already stored and must never
        // be flipped to rejected by a coverage warning (item 5335).
        try {
            this.checkIngestPairCoverage(sourceChain, r.round, r.pairs);
        } catch (e) {
            logger.warn(nodeUtil.format('PriceAggregator: pair-coverage check failed for round ' + r.round + ':', e.message));
        }
    }
    return { stored, duplicates };
}

// Tell the batch rail these rounds are on chain, WHETHER OR NOT any row was
// stored. On a validator every round is normally a duplicate here (it finalized
// them itself), so the stored rows the publisher's observation prune keys on
// never appear, and its buffer kept every round it ever finalized until the
// catch-up sweep re-published them as duplicates. The batch header is
// the chain-derived range and this push reaches every hub, so it is the one
// place a follower learns that a window it did not lead has landed. A batch that stamps
// no landing clock is not a landing, so its rounds stay buffered.
function noteLandedBatchToPublisher(sourceChain, batchData, head) {
    if (head.admitsStamp === false) return;
    let landedPublisher = this.hub && this.hub.oraclePublisher;
    if (landedPublisher && typeof landedPublisher.noteBatchLanded === 'function') {
        try {
            landedPublisher.noteBatchLanded(head.firstRound, head.lastRound,
                { sourceChain: sourceChain, actionIndex: batchData.action_index,
                    rounds: batchData.rounds.map(round => round.round) });
        } catch (e) {
            logger.warn(nodeUtil.format('PriceAggregator: could not hand the landed batch [' + head.firstRound + '..' +
                head.lastRound + '] to the publisher; its rounds stay buffered:', e && e.message));
        }
    }
}

async function storeVerifiedBatch(sourceChain, batchData, options, head, parsed, structural, fence, refuse) {
    if (Number.isFinite(fence.batchActionIndex)) {
        let wm = await this.db.getPriceIngestWatermark(sourceChain || '', this.fenceNetwork());
        if (wm && fence.pushGeneration <= wm.retraction_generation &&
            fence.batchActionIndex >= wm.from_action_index) {
            this.warnIngestFenceRejection(
                sourceChain, 'PRICE batch', fence.pushGeneration, fence.batchActionIndex, wm);
            return refuse('stale (retracted generation)');
        }
    }

    let verified = await verifyBatchQuorum.call(this, structural.sigs, head, parsed.rounds);
    if (verified.reason) return refuse(verified.reason);
    head.admitsStamp = admitsBatchStamp(this.hub && this.hub.network, sourceChain, head.btcBlockHeight);

    let result = await storeBatchRounds.call(this, sourceChain, head, parsed.rounds, verified, fence, options);
    if (result.reason) return result;

    logger.info('PriceAggregator: accepted batch [' + head.firstRound + '..' + head.lastRound + '] from '
        + (sourceChain || 'unknown') + ' (' + result.stored + ' stored, ' + result.duplicates + ' duplicate round(s), '
        + verified.validatorCount + ' sigs)');
    noteLandedBatchToPublisher.call(this, sourceChain, batchData, head);
    return { accepted: true, stored: result.stored, duplicates: result.duplicates, rejected: 0 };
}

module.exports = {

    // Stamp the LANDING clock of the batch that carried `round` onto rows of that
    // round which are already finalized here, and re-emit whatever it changed so every
    // mirror following this hub converges on the same value.
    //
    // EARLIEST LANDING WINS. Overlapping and re-published batches carry the same rounds
    // by design (D25), so taking the minimum makes the stored clock independent of the
    // order a hub happened to receive them in; two hubs that saw the same chain end up
    // bounding fee pricing identically, which is the whole point of the column.
    //
    // Returns the number of rows re-emitted (0 when an earlier batch already stamped
    // the round at or below this clock).
    async stampBatchLanding(round, blockTime) {
        let landed = Number(blockTime);
        if (!Number.isSafeInteger(landed) || landed <= 0) return 0;
        try {
            await this.db.updatePriceSnapshotByRoundNumber(landed, round, landed);
            // Re-read rather than trust an affected-row count: the mirror applier is an
            // upsert keyed on (round_number, coin_pair), so it needs the WHOLE row, and
            // selecting the rows that now carry THIS clock also skips the no-op case
            // without asking the driver for a count it does not uniformly report.
            let rows = await this.db.findPriceSnapshotsByRoundNumberAndBatchBlockTime(round, landed);
            for (let row of (rows || [])) {
                this.emit('row:inserted', { table: 'price_snapshots', row: row, origin: 'chain-ingest' });
            }
            return (rows || []).length;
        } catch (err) {
            // Never fatal: the round is finalized either way, and an unstamped round
            // reads as NOT LANDED, which fails fee pricing closed rather than pricing
            // against a round the chain has not shown. Loud, because a hub that cannot
            // stamp holds the fee gate shut for its own indexers once the bound is armed.
            logger.error(nodeUtil.format('PriceAggregator: could not stamp the landing clock for round ' +
                round + ':', err));
            return 0;
        }
    },

    // PRICE v0 (batch) ingest: ONE quorum signature set over a WINDOW of full-body
    // rounds. Same posture as receiveValidatedRound (the pusher's local validation is
    // never trusted; every signature is re-verified here against the canonical bytes
    // the validators signed), with the two differences the batch shape forces:
    //
    //   - the signature set is verified ONCE, because it covers every round in the
    //     window. A signature or structural failure therefore rejects the WHOLE batch,
    //     exactly as it rejects a whole round in v0: a signed batch is atomic.
    //   - dedupe is PER ROUND, not the whole-call early return receiveValidatedRound
    //     uses. Overlapping and re-published batches are expected (leaders may split a
    //     window differently, D25), so a whole-call return over one already-finalized
    //     round would silently drop the five good rounds sharing the batch, and under
    //     batching the batch is the SOLE carrier of those rounds for a chain-only node.
    //
    // Returns { accepted, stored, duplicates, rejected } (D13). `accepted` is true iff
    // every round either stored or deduped; `reason` names the cause when it is not.
    async receiveValidatedBatch(sourceChain, batchData, options) {
        let roundCount = (batchData && Array.isArray(batchData.rounds)) ? batchData.rounds.length : 0;
        // Whole-batch rejection: nothing stored, nothing deduped, every round refused.
        let refuse = (reason) => ({ accepted: false, stored: 0, duplicates: 0, rejected: roundCount, reason });

        let head = validateBatchWindow.call(this, sourceChain, batchData);
        if (head.reason) return refuse(head.reason);
        let anchors = validateBatchAnchors.call(this, batchData);
        if (anchors.reason) return refuse(anchors.reason);
        Object.assign(head, anchors);

        let parsed = validateBatchRounds.call(this, batchData, head);
        if (parsed.reason) return refuse(parsed.reason);
        let anchorReason = refuseUnanchoredOrStraddlingBatch.call(this, head.btcBlockHeight, parsed.rounds);
        if (anchorReason) return refuse(anchorReason);

        let structural = validateBatchSigs(batchData);
        if (structural.reason) return refuse(structural.reason);

        let fence = batchFenceInputs(batchData);
        if (fence.reason) return refuse(fence.reason);
        return this.trackPriceWrite(sourceChain, fence.batchActionIndex, fence.pushGeneration, () =>
            storeVerifiedBatch.call(
                this, sourceChain, batchData, options, head, parsed, structural, fence, refuse));
    }

};
