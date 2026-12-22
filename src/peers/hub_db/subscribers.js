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
 * XChain Hub - Hub DB Subscriber Registry
 *
 * Who is subscribed to the hub DB mirror stream: admitting a socket under
 * the per-IP and total caps, the 'ready' acknowledgement that hands it the
 * current row ceilings, removal, and the forced resync that drops every
 * socket after a row event this producer could not deliver.
 *
 ********************************************************************/

const { getLogger } = require('../../observability');
const { OPTIONAL_MIRROR_TABLES, requestedOptionalTables, subscriberWants } = require('./optional_tables.js');
const logger = getLogger();

async function readFailoverMaxIds(db, maxIds) {
    try {
        let bt = await db.getBridgeTransfersMaxLiveId();
        maxIds.bridge_transfers = (bt.length > 0 && bt[0].max_id != null) ? Number(bt[0].max_id) : 0;
    } catch (e) { /* table may not exist yet */ }
    try {
        let ps = await db.getPolicySnapshotsMaxId();
        maxIds.policy_snapshots = (ps.length > 0 && ps[0].max_id != null) ? Number(ps[0].max_id) : 0;
    } catch (e) { /* table may not exist yet */ }
    try {
        let ls = await db.getListSnapshotsMaxId();
        maxIds.list_snapshots = (ls.length > 0 && ls[0].max_id != null) ? Number(ls[0].max_id) : 0;
    } catch (e) { /* table may not exist yet */ }
}

// Reads the insert-only mirror tables whose ceilings use an unfiltered MAX(id).
async function readTailMaxIds(db, maxIds) {
    try {
        // Third member of the hub-state mirror set (see anchor_reward_attestations
        // above; this list must move in lockstep with HUB_STATE_TABLES). The catch
        // below is empty by design and therefore silent, so a table name that does
        // not exist leaves the key absent with no log line, and an absent key gates
        // the consumer's gap catch-up for the table OFF entirely.
        // Unfiltered MAX(id), like anchor_reward_attestations and unlike the two
        // cross_chain_* entries: attestation_responses is insert-only and never
        // retracted, so a status filter would advertise a ceiling BELOW what the
        // snapshot feed serves and strand the catch-up.
        let ar = await db.getAttestationResponsesMaxId();
        maxIds.attestation_responses = (ar.length > 0 && ar[0].max_id != null) ? Number(ar[0].max_id) : 0;
    } catch (e) { /* table may not exist yet */ }
    try {
        // Unfiltered MAX(id): the snapshot feed serves every row in this
        // append-only table, and the ceiling also enables stale-cursor reset.
        const rt = await db.getRemoteTokenSnapshotsMaxId();
        maxIds.remote_token_snapshots = (rt.length > 0 && rt[0].max_id != null) ? Number(rt[0].max_id) : 0;
    } catch (e) { /* table may not exist yet */ }
}

// The anchored row store ceilings, read only for a subscriber that asked for these
// optional tables. Filtered to anchored batches like the snapshot pages, because a
// proposed or signed batch can hold ids above the last anchored one and an unfiltered
// ceiling would keep a consumer catching up to rows the feed never serves.
async function readRootArchiveMaxIds(db, maxIds, wanted) {
    if (wanted.has('anchor_root_batches')) try {
        const rb = await db.getAnchorRootBatchesMaxAnchoredId();
        maxIds.anchor_root_batches = (rb.length > 0 && rb[0].max_id != null) ? Number(rb[0].max_id) : 0;
    } catch (e) { /* table may not exist yet */ }
    if (wanted.has('anchor_root_rows')) try {
        const rr = await db.getAnchorRootRowsMaxAnchoredId();
        maxIds.anchor_root_rows = (rr.length > 0 && rr[0].max_id != null) ? Number(rr[0].max_id) : 0;
    } catch (e) { /* table may not exist yet */ }
}

// The per-table max row IDs the 'ready' frame carries. Each read is guarded on its
// own, so a table the schema has not created yet leaves its key absent instead
// of failing the whole acknowledgement.
async function readMaxIds(db, wanted) {
    let maxIds = {};
    if (db) {
        try {
            let ps = await db.getPriceSnapshotsMaxId();
            maxIds.price_snapshots = (ps.length > 0 && ps[0].max_id != null) ? Number(ps[0].max_id) : 0;
        } catch (e) { /* table may not exist yet */ }
        try {
            let op = await db.getOraclePricesMaxId();
            maxIds.oracle_prices = (op.length > 0 && op[0].max_id != null) ? Number(op[0].max_id) : 0;
        } catch (e) { /* table may not exist yet */ }
        try {
            // Exclude retracted rows so the advertised max_id matches what the snapshot feed
            // serves (it filters status<>'retracted'); otherwise a retracted max-id row keeps
            // the consumer's gap-detection catch-up firing forever (localMax never reaches it).
            let cm = await db.getCrossChainMatchesMaxLiveId();
            maxIds.cross_chain_matches = (cm.length > 0 && cm[0].max_id != null) ? Number(cm[0].max_id) : 0;
        } catch (e) { /* table may not exist yet */ }
        try {
            let cs = await db.getCapabilitySnapshotsMaxId();
            maxIds.capability_snapshots = (cs.length > 0 && cs[0].max_id != null) ? Number(cs[0].max_id) : 0;
        } catch (e) { /* table may not exist yet */ }
        try {
            let sc = await db.getStateCheckpointsMaxId();
            maxIds.state_checkpoints = (sc.length > 0 && sc[0].max_id != null) ? Number(sc[0].max_id) : 0;
        } catch (e) { /* table may not exist yet */ }
        try {
            // Second member of the indexer's hub-state mirror set (HubDbSync's
            // HUB_STATE_TABLES pairs it with state_checkpoints above; this list must move
            // in lockstep with that one). It is NOT in the consumer's FULL_REPAGE_TABLES,
            // so the since_id cursor plus this advertised ceiling is the only thing that
            // repairs the subscribe-to-bootstrap window for it; with no entry the
            // consumer's catch-up branch is gated off entirely. No status filter: the
            // table is append-only, never retracted, and the snapshot endpoint serves it
            // unfiltered, so an unfiltered MAX(id) is exactly the ceiling that feed reaches.
            let ra = await db.getAnchorRewardAttestationsMaxId();
            maxIds.anchor_reward_attestations = (ra.length > 0 && ra[0].max_id != null) ? Number(ra[0].max_id) : 0;
        } catch (e) { /* table may not exist yet */ }
        try {
            let cc = await db.getCrossChainCallsMaxLiveId();
            maxIds.cross_chain_calls = (cc.length > 0 && cc[0].max_id != null) ? Number(cc[0].max_id) : 0;
        } catch (e) { /* table may not exist yet */ }
        await readFailoverMaxIds(db, maxIds);
        await readTailMaxIds(db, maxIds);
        await readRootArchiveMaxIds(db, maxIds, wanted);
    }
    return maxIds;
}

async function readHubInstanceId(db) {
    if (!db || typeof db.getHubInstanceId !== 'function') return null;
    const hubInstanceId = await db.getHubInstanceId();
    if (typeof hubInstanceId !== 'string' || !hubInstanceId)
        throw new Error('Hub database instance identity is unavailable');
    return hubInstanceId;
}

class HubDbSubscribers {

    // Add a new subscriber WebSocket. Sends a 'ready' acknowledgement once the
    // subscriber is registered so the client knows its subscription is active.
    // Includes the current per-table max row IDs (when a DB connection is available)
    // so the client can detect and fill any narrow gap between the subscription point
    // and its subsequent REST bootstrap response.
    async addSubscriber(ws, req) {
        if (this.subscribers.size >= this.maxSubscribers) {
            try { ws.close(1013, 'Too many subscribers'); } catch (e) { /* ignore */ }
            return;
        }
        let ip = req ? (req.socket && req.socket.remoteAddress) || 'unknown' : 'unknown';
        if (!this.ipConnections.has(ip)) this.ipConnections.set(ip, new Set());
        let ipSet = this.ipConnections.get(ip);
        if (ipSet.size >= this.maxPerIp) {
            try { ws.close(1008, 'Too many connections from this IP'); } catch (e) { /* ignore */ }
            return;
        }

        this.subscribers.add(ws);
        ipSet.add(ws);
        ws._hubIp = ip;
        ws._hubBuffered = 0;
        ws._hubOptionalTables = requestedOptionalTables(req);

        ws.on('close', () => this.removeSubscriber(ws));
        ws.on('error', () => this.removeSubscriber(ws));

        logger.info('HubDbBroadcaster: subscriber added (' + this.subscribers.size + ' total)');

        // Before max_ids is read, so the ready frame's row snapshot is no older than it was.
        await this.ensureCapabilityTip();
        const maxIds = await readMaxIds(this.db, ws._hubOptionalTables);
        let hubInstanceId;
        try {
            hubInstanceId = await readHubInstanceId(this.db);
        } catch (e) {
            this.removeSubscriber(ws);
            try { ws.close(1011, 'Hub database identity unavailable'); } catch (closeError) { /* ignore */ }
            throw e;
        }
        this.sendReadyFrame(ws, maxIds, hubInstanceId, this.isCaughtUp());
    }

    // The 'ready' acknowledgement, then any signed deletions the socket must replay.
    sendReadyFrame(ws, maxIds, hubInstanceId, caughtUp) {
        try {
            // watermark_interval_ms lets the consumer size its heartbeat watchdog from
            // the hub's ACTUAL cadence instead of a locally-guessed env default, so an
            // operator raising WS_WATERMARK_INTERVAL_MS on the hub can never make a
            // consumer terminate a healthy socket: the two knobs are linked on the wire,
            // and the hub clamps the value to the ceiling consumers adopt
            // (WATERMARK_INTERVAL_MAX_MS in hub_db_broadcaster.js), so the wire never
            // carries a cadence a consumer would refuse. Additive: older consumers ignore the field.
            // `heights` rides the ready frame as well as the heartbeat: without it
            // every reconnect stalls every height-keyed barrier for one watermarkIntervalMs
            // before the first heartbeat arrives, on a path that runs after every dropped
            // socket and every resync.
            const ready = { type: 'ready', max_ids: maxIds, hub_instance_id: hubInstanceId, caught_up: caughtUp, watermark: Math.floor(Date.now() / 1000), watermark_interval_ms: this.watermarkIntervalMs, heights: this.admissionHeights(undefined, caughtUp) };
            // Omitted while empty: the ready frame's shape stays the one a consumer already
            // pins, and an absent map reads as no claim exactly as an empty one does.
            const landed = this.landedMap(caughtUp);
            if (Object.keys(landed).length > 0) ready.landed = landed;
            // Omitted unless advertised, for the same reason: an older consumer ignores it,
            // and a hub that cannot reach a coverage mark must not make indexers hold on one.
            Object.assign(ready, this.capabilityCoverageFields());
            // Only for a socket that asked: the consumer drains and gates on exactly these.
            if (ws._hubOptionalTables instanceof Set && ws._hubOptionalTables.size > 0)
                ready.optional_tables = OPTIONAL_MIRROR_TABLES.filter(t => ws._hubOptionalTables.has(t));
            ws.send(JSON.stringify(ready));
            this.replayDeletions(ws);
        } catch (e) { /* ignore */ }
    }

    removeSubscriber(ws) {
        if (this.subscribers.has(ws)) {
            this.subscribers.delete(ws);
            let ip = ws._hubIp;
            if (ip && this.ipConnections.has(ip)) {
                let ipSet = this.ipConnections.get(ip);
                ipSet.delete(ws);
                if (ipSet.size === 0) this.ipConnections.delete(ip);
            }
            logger.info('HubDbBroadcaster: subscriber removed (' + this.subscribers.size + ' remaining)');
        }
    }

    // Force every subscriber to reconnect after a row event this producer could NOT
    // deliver. The watermark heartbeat certifies "you have every row produced through
    // ts" on a wall clock that never learns a broadcast was dropped, and a consumer's
    // only gap repair (the max_ids catch-up in its bootstrap) runs at connect time, so
    // a silently-dropped row leaves the consumer certifying completeness past a
    // committed row forever. Closing the socket is the sanctioned repair:
    // the consumer resets its drain gate on close, reconnects, and re-drains from the
    // max_ids in the next 'ready' frame. 1012 (Service Restart) is a retryable close
    // code. Returns how many sockets were dropped, so the caller can log the repair.
    // A table names the one stream that missed a row; only sockets receiving that
    // table's rows are dropped, so a gap in an optional table never resyncs a consumer
    // that never asked for it.
    dropAllForResync(reason, table) {
        let why = reason || 'resync';
        let dropped = 0;
        for (let ws of Array.from(this.subscribers)) {
            if (table !== undefined && !subscriberWants(ws, table)) continue;
            try { ws.close(1012, why); } catch (e) { /* ignore */ }
            this.removeSubscriber(ws);
            dropped++;
        }
        if (dropped > 0)
            logger.warn('HubDbBroadcaster: dropped ' + dropped + ' subscriber(s) for resync (' + why + ')');
        return dropped;
    }

    getSubscriberCount() {
        return this.subscribers.size;
    }

    // How many sockets receive a table's live rows; every socket for a non-optional table.
    getSubscriberCountFor(table) {
        let count = 0;
        for (let ws of this.subscribers) if (subscriberWants(ws, table)) count++;
        return count;
    }
}

module.exports = HubDbSubscribers;
