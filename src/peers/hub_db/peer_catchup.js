'use strict';
const nodeUtil = require('node:util');
const { getLogger } = require('../../observability');
const registry = require('./catchup_verifiers.js');
const { createIndexerReadMemo } = require('../../oracle/price_aggregator/capability_catchup_verifier.js');
const { createCatchupState } = require('./catchup_state.js');
const { createPeerFeedBackoff } = require('./peer_feed_backoff.js');
const { createRefusalMemo, DEFAULT_REFUSAL_MEMO_PATH } = require('./refusal_memo.js');
const { groupKey } = require('./price_round_groups.js');
const { withoutWireId, verifiedRowOr, notMirrored, rowAlreadyHeld, storeVerifiedRow,
    storeVerifiedRound, localRoundRows } = require('./catchup_rows.js');
const { processRoundGroup, settlePooledRounds, verifierAccepted, refusalReason, countRefusal, logRefusal, rowBytes,
    KNOWN_REFUSAL, MAX_POOLED_ROUNDS, MAX_POOLED_ROWS_PER_ROUND,
    MAX_POOLED_BYTES_PER_ROUND, MAX_POOLED_BYTES_PER_WALK, MAX_BUFFERED_BYTES_PER_WALK
} = require('./price_round_walk.js');
const { connectedSignerPeers } = require('./signer_peers.js');
const { peerFeedUrl, requestJson, MAX_RESPONSE_BYTES, RESPONSE_TOO_LARGE } = require('./peer_feed_http.js');
const { catchupFailureReason, fetchPage } = require('./peer_catchup/request_policy.js');
const { beginWalkResume, catchupWalkKey, processWalkPages,
    saveAbortedWalkResume, tablesInCatchupOrder } = require('./peer_catchup/walk_progress.js');
const DEFAULT_PAGE_SIZE = 10000, DEFAULT_WARN_INTERVAL_MS = 60000;
const DEFAULT_RETRY_INTERVAL_MS = 5000, DEFAULT_MAX_RETRY_INTERVAL_MS = 300000;
const DEFAULT_INDEXER_READ_INTERVAL_MS = 200;
const DEFAULT_REQUEST_TIMEOUT_MS = 15000, DEFAULT_BOOT_GRACE_MS = 30000;
const WALK_COMPLETE = 'complete', WALK_LEFT_BEHIND = 'left_behind', WALK_UNSERVED = 'unserved';
function positiveOr(value, fallback) {
    return Number(value) > 0 ? Number(value) : fallback;
}
// Refused rows that got no individual line (not already known, past the cap).
const suppressedNote = w => (w.refused - w.knownRefused - w.refusalLines > 0
    ? '; ' + (w.refused - w.knownRefused - w.refusalLines) + ' per-row refusal line(s) suppressed' : '');
class HubDbPeerCatchup {
    constructor(options) {
        const opts = options || {};
        this.db = opts.db; this.hub = opts.hub || null;
        this.peerManager = opts.peerManager;
        this.feedKey = opts.feedKey || '';
        this.network = opts.network != null ? String(opts.network) : '';
        this.pageSize = Math.min(positiveOr(opts.pageSize, DEFAULT_PAGE_SIZE), DEFAULT_PAGE_SIZE);
        this.pageLimits = new Map();
        this.resumeCursors = new Map();
        this.maxPooledRounds = positiveOr(opts.maxPooledRounds, MAX_POOLED_ROUNDS);
        this.maxPooledRowsPerRound = positiveOr(opts.maxPooledRowsPerRound, MAX_POOLED_ROWS_PER_ROUND);
        this.maxPooledBytesPerRound = positiveOr(opts.maxPooledBytesPerRound, MAX_POOLED_BYTES_PER_ROUND);
        this.maxPooledBytesPerWalk = positiveOr(opts.maxPooledBytesPerWalk, MAX_POOLED_BYTES_PER_WALK);
        this.maxBufferedBytesPerWalk = positiveOr(opts.maxBufferedBytesPerWalk, MAX_BUFFERED_BYTES_PER_WALK);
        this.warnIntervalMs = positiveOr(opts.warnIntervalMs, DEFAULT_WARN_INTERVAL_MS);
        this.retryIntervalMs = positiveOr(opts.retryIntervalMs, DEFAULT_RETRY_INTERVAL_MS);
        this.maxRetryIntervalMs = positiveOr(opts.maxRetryIntervalMs, DEFAULT_MAX_RETRY_INTERVAL_MS);
        this.indexerReadIntervalMs = opts.indexerReadIntervalMs === 0
            ? 0 : positiveOr(opts.indexerReadIntervalMs, DEFAULT_INDEXER_READ_INTERVAL_MS);
        this.currentRetryIntervalMs = this.retryIntervalMs; this.nextRetryAt = 0; this.backoffMonitor = null;
        this.feedBackoff = createPeerFeedBackoff({ retryIntervalMs: this.retryIntervalMs,
            maxRetryIntervalMs: this.maxRetryIntervalMs, now: () => Date.now() });
        this.refusals = createRefusalMemo({ maxEntries: opts.refusalMemoEntries, filePath: opts.refusalMemoPath,
            store: opts.refusalStore, warn: line => this.logger.warn(line) });
        this.requestTimeoutMs = positiveOr(opts.requestTimeoutMs, DEFAULT_REQUEST_TIMEOUT_MS);
        this.trustedFeedUrls = new Set();
        this.logger = opts.logger || getLogger();
        this.fetchPage = opts.fetchPage || fetchPage.bind(null, this);
        this.getVerifier = opts.getVerifier || registry.getCatchupVerifier;
        this.hasRow = opts.hasRow || ((table, row) => rowAlreadyHeld(this.db, table, row));
        this.storeRow = opts.storeRow || ((table, row) => storeVerifiedRow(this.db, table, row, this.network));
        this.storeRound = opts.storeRound || ((table, rows) => storeVerifiedRound(this.db, table, rows));
        this.localRoundRows = opts.localRoundRows || ((table, row) => localRoundRows(this.db, table, row));
        this.tables = opts.tables || registry.MIRRORED_TABLES;
        this.state = createCatchupState(this.tables);
        // Usable peers seen by the last run. Zero means no signer-set peer to fetch from, so the hub
        // serves as v0.21.3 did (always caught up) rather than freezing admission for every reader.
        this.lastUsablePeerCount = 0;
        // Peers dial in after the API opens, so for bootGraceMs after start() "no peer yet" is not
        // "no peer to catch up against": not caught up until a peer connects or the grace ends.
        this.bootGraceMs = opts.bootGraceMs === 0 ? 0 : positiveOr(opts.bootGraceMs, DEFAULT_BOOT_GRACE_MS);
        this.bootGraceUntil = 0;
        this.lastUngatedWarnAt = this.runningPromise = null;
        this.rerunRequested = false; this.warnTimer = this.retryTimer = this.lastNoPeerWarnAt = null;
        this.lastNoFeedUrlWarnAt = new Map();
        this.lastUnservedWarnAt = null;
        // Tables the last walk found no peer to serve, with the last refusal each peer gave.
        this.unserved = new Map();
        this.started = false;
        this.onPeerConnect = peerAddr => this.isListedSignerPeer(peerAddr) && this.schedule();
    }

    start() {
        if (this.started) return this.runningPromise || Promise.resolve();
        this.started = true;
        this.bootGraceUntil = Date.now() + this.bootGraceMs;
        if (this.peerManager && typeof this.peerManager.on === 'function') this.peerManager.on('peer:connect', this.onPeerConnect);
        if (this.peerManager && typeof this.peerManager.on === 'function') this.peerManager.on('peer:feed', this.onPeerConnect);
        this.warnTimer = setInterval(() => this.warnIfNoPeer(), this.warnIntervalMs).unref();
        this.retryTimer = setInterval(() => this.onRetryTick(), this.retryIntervalMs).unref();
        return this.schedule();
    }

    stop() {
        clearInterval(this.warnTimer);
        clearInterval(this.retryTimer);
        this.warnTimer = this.retryTimer = null; this.bootGraceUntil = 0;
        if (this.peerManager && typeof this.peerManager.removeListener === 'function') {
            this.peerManager.removeListener('peer:connect', this.onPeerConnect);
            this.peerManager.removeListener('peer:feed', this.onPeerConnect);
        }
        this.started = false;
    }

    isListedSignerPeer(peerAddr) {
        const peers = connectedSignerPeers(this.peerManager);
        return peers.some(peer => peerAddr == null || peer.addr === peerAddr || peer.identity === peerAddr);
    }

    // Rerun a walk whose snapshot read this hub's own rate-limit backoff deferred, once, when that window
    // closes and outside the ladder; that early walk records no deferral of its own.
    onRetryTick() {
        if (this.runningPromise) return;
        if (this.allCaughtUp()) this.currentRetryIntervalMs = this.retryIntervalMs;
        else if (this.retryDue()) this.schedule({ onlyBehind: true }).then(() => this.backOffRetry());
        else if (this.backoffMonitor && !this.backoffMonitor.inBackoff() && this.retryDue(true)) {
            this.backoffMonitor = null; this.schedule({ onlyBehind: true, early: true });
        }
    }

    retryDue(outsideLadder) {
        const peers = connectedSignerPeers(this.peerManager);
        const feedUrls = peers.map(peer => peer.feedUrl).filter(Boolean);
        const now = Date.now();
        return peers.length > 0 && (outsideLadder === true || now >= this.nextRetryAt) &&
            now >= this.feedBackoff.earliestRetryAt(feedUrls);
    }

    backOffRetry() {
        if (this.allCaughtUp()) {
            this.currentRetryIntervalMs = this.retryIntervalMs;
            return;
        }
        this.nextRetryAt = Date.now() + this.currentRetryIntervalMs;
        this.currentRetryIntervalMs = Math.min(this.currentRetryIntervalMs * 2, this.maxRetryIntervalMs);
    }

    schedule(options) {
        if (this.runningPromise) {
            this.rerunRequested = true;
            return this.runningPromise;
        }
        // Log a failed run here so runningPromise always resolves (callers drop or .then() it).
        this.runningPromise = this.run(options).catch((e) => {
            this.logger.warn(nodeUtil.format('Hub DB peer catch-up run failed:', e && e.message ? e.message : e));
        }).finally(() => {
            this.runningPromise = null;
            if (this.rerunRequested) {
                this.rerunRequested = false;
                this.schedule();
            }
        });
        return this.runningPromise;
    }

    tableCaughtUp(table) { return this.state.isTableCaughtUp(table); }
    caughtUpState() { return this.state.status(); }
    allCaughtUp() { return this.state.isCaughtUp(); }

    // Health telemetry. Gives the same answer isCaughtUp() gives but never logs, so a health poll
    // cannot emit the ungated warning. A table no peer can serve stays not caught up forever, so
    // the refusal each peer gave is named here instead of living only in a periodic warn line.
    getStats() {
        const ungated = this.lastUsablePeerCount === 0 && Date.now() >= this.bootGraceUntil;
        const caughtUp = this.lastUsablePeerCount === 0 ? ungated : this.state.isCaughtUp();
        const unserved = [...this.unserved].map(([table, peers]) => ({
            table, reason: peers.map(p => p.reason).join('; '), peers }));
        return { caught_up: caughtUp, ungated, tables: this.caughtUpState(), unserved };
    }

    isCaughtUp() {
        if (this.lastUsablePeerCount === 0) {
            if (Date.now() < this.bootGraceUntil) return false;
            this.warnIfUngated();
            return true;
        }
        return this.state.isCaughtUp();
    }

    warnIfUngated() {
        const now = Date.now();
        if (this.lastUngatedWarnAt !== null && now - this.lastUngatedWarnAt < this.warnIntervalMs) return false;
        this.lastUngatedWarnAt = now;
        this.logger.warn('Hub DB peer catch-up: no usable signer-set peer; admission is not gated on catch-up');
        return true;
    }

    async run(options) {
        const onlyBehind = Boolean(options && options.onlyBehind);
        const peers = connectedSignerPeers(this.peerManager);
        if (peers.length === 0) {
            this.lastUsablePeerCount = 0;
            this.warnIfNoPeer();
            return this.caughtUpState();
        }
        const fetchablePeers = peers.filter(peer => peer.feedUrl || (this.warnIfNoFeedUrl(peer) && false));
        this.trustedFeedUrls = new Set(fetchablePeers.filter(peer => peer.trustedFeedUrl === true)
            .map(peer => peer.feedUrl));
        this.lastUsablePeerCount = fetchablePeers.length;
        // Only a peer this hub can page from ends the boot grace: a signer peer whose feed URL is
        // not known yet leaves the count at zero, which must not read as caught up during boot.
        if (fetchablePeers.length > 0) this.bootGraceUntil = 0;
        const reads = createIndexerReadMemo(this.db, this.indexerReadIntervalMs);
        const unserved = [];
        for (const table of tablesInCatchupOrder(this.tables)) {
            if (onlyBehind && this.state.isTableCaughtUp(table)) continue;
            const verifier = this.getVerifier(table);
            if (!verifier) continue;
            if (await this.walkTable(fetchablePeers, table, verifier, reads) === WALK_UNSERVED) unserved.push(table);
        }
        if (!(options && options.early)) this.backoffMonitor = reads.backoffMonitor || (unserved.length ? this.backoffMonitor : null);
        this.warnIfUnserved(unserved, fetchablePeers);
        return this.caughtUpState();
    }

    // Backed-off peers are skipped silently, so name every unserved table and peer once per interval.
    warnIfUnserved(tables, peers) {
        const now = Date.now();
        if (tables.length === 0 || peers.length === 0) return false;
        if (this.lastUnservedWarnAt !== null && now - this.lastUnservedWarnAt < this.warnIntervalMs) return false;
        this.lastUnservedWarnAt = now;
        this.logger.warn('Hub DB peer catch-up: no peer served ' + tables.join(', ') +
            ' (peers: ' + peers.map(peer => peer.feedUrl).join(', ') + '); not caught up');
        return true;
    }

    async walkTable(peers, table, verifier, reads) {
        const refusals = [];
        for (const peer of peers) {
            if (this.feedBackoff.isBackedOff(peer.feedUrl)) continue;
            try {
                const left = await this.catchUpTable(peer.feedUrl, table, verifier, peer.identity, reads);
                this.feedBackoff.noteSuccess(peer.feedUrl);
                const outcome = left === true ? WALK_LEFT_BEHIND : WALK_COMPLETE;
                this.unserved.delete(table);
                this.finishTableWalk(table, outcome);
                return outcome;
            } catch (e) {
                this.feedBackoff.noteFailure(peer.feedUrl, e);
                refusals.push({ peer: peer.feedUrl, reason: catchupFailureReason(e) });
                this.logger.warn(nodeUtil.format('Hub DB peer catch-up failed for ' + table +
                    ' from ' + peer.feedUrl + ':', e && e.message ? e.message : e));
            }
        }
        // Peers skipped as backed off leave no new refusal: keep the last reasons rather than blank them.
        if (refusals.length > 0 || !this.unserved.has(table)) this.unserved.set(table, refusals);
        this.finishTableWalk(table, WALK_UNSERVED);
        return WALK_UNSERVED;
    }

    // A table changes state only when its walk ends, so readers never see it flip mid-walk.
    // A walk no peer served is no evidence of a missing row: the table keeps the state it had.
    finishTableWalk(table, outcome) {
        if (outcome === WALK_COMPLETE) this.state.markCaughtUp(table);
        else if (outcome === WALK_LEFT_BEHIND) this.state.markBehind(table);
    }

    warnIfNoPeer() {
        if (connectedSignerPeers(this.peerManager).length > 0) return false;
        const now = Date.now();
        if (this.lastNoPeerWarnAt !== null && now - this.lastNoPeerWarnAt < this.warnIntervalMs) return false;
        this.lastNoPeerWarnAt = now;
        this.logger.warn('Hub DB peer catch-up: no connected signer-set peer; all uncaught tables remain not caught up');
        return true;
    }

    warnIfNoFeedUrl(peer) {
        const name = peer.identity || peer.addr;
        const now = Date.now();
        const lastWarnAt = this.lastNoFeedUrlWarnAt.get(name);
        if (lastWarnAt !== undefined && now - lastWarnAt < this.warnIntervalMs) return false;
        this.lastNoFeedUrlWarnAt.set(name, now);
        this.logger.warn('Hub DB peer catch-up: connected signer-set peer ' + name +
            ' has no fetchable feed URL; skipping');
        return true;
    }

    async verifyRow(verifier, row, context) {
        try { return await verifier(row, context); }
        catch (e) { return { ok: false, reason: e && e.message ? e.message : String(e) }; }
    }

    async catchUpTable(peer, table, verifier, peerIdentity, reads) {
        const walk = { peer, table, verifier, peerIdentity, reads,
            ...beginWalkResume(this.resumeCursors, peer, table), leftBehind: false,
            roundGroups: new Map(), roundGroupBytes: 0,
            refused: 0, knownRefused: 0, refusalLines: 0,
            limit: this.pageLimits.get(catchupWalkKey(peer, table)) || this.pageSize };
        try {
            await processWalkPages(this, walk);
            return this.endWalk(walk);
        } catch (error) {
            walk.aborted = true;
            const safeCursor = walk.safeCursor;
            await this.salvageAbortedWalk(walk);
            saveAbortedWalkResume(this.resumeCursors, walk, safeCursor);
            this.refusals.flush();
            throw error;
        }
    }
    async salvageAbortedWalk(walk) {
        try { await this.flushRoundGroups(walk); }
        catch (error) {
            this.logger.warn(nodeUtil.format('Hub DB peer catch-up abort salvage failed while flushing groups:',
                error && error.message ? error.message : error));
        }
        try { await settlePooledRounds(this, walk); }
        catch (error) {
            this.logger.warn(nodeUtil.format('Hub DB peer catch-up abort salvage failed while settling rounds:',
                error && error.message ? error.message : error));
        }
    }
    async fetchPageWithResize(walk) {
        for (;;) {
            try { return await this.fetchPage(walk.peer, walk.table, walk.cursor, walk.limit); }
            catch (error) {
                if (!error || error.code !== RESPONSE_TOO_LARGE || walk.limit <= 1) throw error;
                const oldLimit = walk.limit;
                let next = Math.max(1, Math.floor(oldLimit / 2));
                if (Number(error.contentLength) > 0) next = Math.min(next,
                    Math.max(1, Math.floor(oldLimit * 0.9 * MAX_RESPONSE_BYTES / Number(error.contentLength))));
                walk.limit = next;
                this.pageLimits.set(walk.resumeKey, next);
                this.logger.warn('Hub DB peer catch-up: reducing ' + walk.table + ' page limit for ' +
                    walk.peer + ' from ' + oldLimit + ' to ' + next + ' after an oversized response');
            }
        }
    }
    async endWalk(walk) {
        await this.flushRoundGroups(walk);
        await settlePooledRounds(this, walk);
        if (walk.refused > 0) this.logger.warn('Hub DB peer catch-up: ' + walk.refused + ' ' + walk.table +
            ' row(s) from ' + walk.peer + ' refused (' + walk.knownRefused + ' already known)' +
            ((walk.capacityTurnedAway || walk.splitRetryQueued) ? '; ' + (walk.capacityTurnedAway || 0) +
            ' capacity turn-away(s); ' + (walk.splitRetryQueued || 0) + ' split round(s) queued' : '') + suppressedNote(walk));
        this.refusals.flush();
        this.resumeCursors.delete(walk.resumeKey);
        return walk.leftBehind;
    }
    async flushRoundGroups(walk) {
        for (const [key, group] of walk.roundGroups) {
            await processRoundGroup(this, walk, key, group);
            walk.roundGroups.delete(key);
            if (walk.roundGroups.size === 0) walk.roundGroupBytes = 0;
            else walk.roundGroupBytes = Math.max(0,
                walk.roundGroupBytes - group.reduce((sum, row) => sum + rowBytes(row), 0));
        }
    }
    async processBatch(walk, rows) {
        for (const row of rows) {
            const key = groupKey(row);
            if (key !== null) {
                const bytes = rowBytes(row);
                if (walk.roundGroupBytes > 0 &&
                    walk.roundGroupBytes + bytes > this.maxBufferedBytesPerWalk) {
                    await this.flushRoundGroups(walk);
                }
                if (!walk.roundGroups.has(key)) walk.roundGroups.set(key, []);
                walk.roundGroups.get(key).push(row);
                walk.roundGroupBytes += bytes;
                continue;
            }
            const localRow = withoutWireId(row);
            if (await this.hasRow(walk.table, localRow)) continue;
            const verdict = await this.verifyWalkRow(walk, row);
            if (verifierAccepted(verdict)) await this.storeRow(walk.table, verifiedRowOr(verdict, localRow));
            else if (!notMirrored(verdict)) countRefusal(walk, verdict);
        }
    }
    // A retryable or failed-read refusal is not remembered because a later walk may accept it. With
    // deferLasting a lasting refusal is returned unlogged and unremembered, for the walk to settle once
    // the rest of a producer round (the rows of priceRoundRows) has had every chance to arrive.
    async verifyWalkRow(walk, row, priceRoundRows, deferLasting) {
        const { peer, table, reads } = walk;
        const identity = walk.peerIdentity || peer;
        const memoKey = priceRoundRows ? this.refusals.keyForGroup(identity, table, priceRoundRows)
            : this.refusals.keyFor(identity, table, row);
        if (this.refusals.has(memoKey)) return KNOWN_REFUSAL;
        const failedBefore = reads ? reads.failedServes : 0;
        const verdict = await this.verifyRow(walk.verifier, row, {
            table, peer, peerIdentity: walk.peerIdentity, db: this.db, authenticated: true, signerSetPeer: true,
            network: this.network, hub: this.hub,
            readCapabilitySnapshot: reads ? reads.read : undefined, priceRoundRows
        });
        if (verifierAccepted(verdict) || notMirrored(verdict)) return verdict;
        const retry = Boolean(verdict && (verdict.retry === true || verdict.retryable === true)) ||
            Boolean(reads && reads.failedServes > failedBefore);
        if (deferLasting && !retry) return { ok: false, reason: refusalReason(verdict), deferred: true, memoKey };
        logRefusal(this, walk, row, verdict);
        if (retry) walk.leftBehind = true;
        else this.refusals.remember(memoKey);
        return verdict;
    }
}

module.exports = Object.assign(HubDbPeerCatchup, {
    connectedSignerPeers, peerFeedUrl, requestJson, rowAlreadyHeld, storeVerifiedRow, DEFAULT_PAGE_SIZE,
    DEFAULT_REFUSAL_MEMO_PATH, MAX_RESPONSE_BYTES, RESPONSE_TOO_LARGE, catchupFailureReason });
