CREATE TABLE anchor_published_archives (
    network     VARCHAR(20)     NOT NULL,             -- mainnet/testnet/regtest (the wrapper checkpoint's network)
    batch_seq   BIGINT UNSIGNED NOT NULL,             -- the archive round's batch_seq (its on-chain identity)
    txid        VARCHAR(64),                          -- DOGE txid of the v1 head once the broadcast returned one (NULL while intent-only)
    intent_at   DATETIME DEFAULT CURRENT_TIMESTAMP,  -- when broadcast intent was durably recorded, BEFORE the v1 send
    sent_at     DATETIME NULL DEFAULT NULL,          -- when the v1 broadcast returned a txid; NULL = intent only
    settled_at   DATETIME NULL DEFAULT NULL,         -- when every completion stage finished; NULL = still in flight
    resume_json  LONGTEXT NULL,                      -- original content identity, chunks and back-fill ids for restart recovery
    send_json    LONGTEXT NULL,                      -- signed transactions of the head, saved before the first is broadcast; an "unsent" mark until then
    search_json  TEXT NULL,                          -- lookups for a head whose signed transactions were not saved: since when they find nothing
    record_at    DATETIME NULL DEFAULT NULL,         -- when this hub armed the row; older than intent_at = armed again by a version without these columns
    backfilled_at DATETIME NULL DEFAULT NULL,        -- local archive rows were stamped for this batch
    finalized_at DATETIME NULL DEFAULT NULL,         -- FINALIZED was sent to peers
    rewarded_at  DATETIME NULL DEFAULT NULL,         -- earned reward work ran, or no reward was due
    PRIMARY KEY (network, batch_seq),
    KEY idx_open_intent (network, settled_at, intent_at)
);

-- The restart-surviving half of the ARCHIVE-anchor at-most-once guard, the archive
-- twin of anchor_published_checkpoints. StateAnchorPublisher._publishArchive
-- broadcasts a v1 head plus N v2 chunks and only afterwards stamps the source rows
-- (_backfillBatch), so a crash in between left the cross_chain_matches /
-- cross_chain_calls / validator_rewards rows still matching the pending selectors
-- (`batch_seq IS NULL OR archived_status <> status`) with nothing anywhere recording
-- that DOGE had already paid for that batch. The next flush then rebuilt the whole
-- archive under a fresh batch seq and re-paid for every chunk.
--
-- The checkpoint marker cannot serve this path: getanchoraction serves
-- CHECKPOINT_VERSIONS only. An archive round reads its own mined state through a
-- different RPC, getarchiveanchor, which StateAnchorPublisher passes to
-- _broadcastWithRetry as the head and per-chunk existsCheck. That lookup answers from
-- parsed on-chain actions, so a send still in the DOGE mempool reads as absent, and
-- the ambiguous-error defer that would otherwise cover that window is in-memory and
-- dies with the process. This table is what makes the record of an archive send
-- DURABLE across a restart.
--
-- Why the hold is per-NETWORK and not per-batch_seq: a rebuild after a crash draws a
-- fresh seq, while the CRC commits to the original seq. The nullable resume record
-- preserves that original content identity, continuation bytes and back-fill ids so an
-- expired intent can finish the old batch before any redraw. A head that is not mined may
-- still wait in the mempool, so an expired row is never bypassed: send_json lets a restart
-- look the exact transaction up and send the same bytes again, and a row without it holds
-- until its head is seen mined or 24 hours of lookups in search_json found it nowhere. The three completion timestamps make every replay
-- idempotent, and `settled_at` releases the path only after all three are present.
--
-- Retention: swept on the same window and the same two invariants as
-- anchor_published_checkpoints (ANCHOR_MARKER_RETENTION_MS, floored at a multiple of
-- ANCHOR_INTENT_TTL_MS, confirmed rows only). This table is the stricter of the pair:
-- _getLiveArchiveIntent reads `settled_at IS NULL` rows only, so a settled row is never
-- read by any live path at all. See _pruneAnchorMarkers.
--
-- Hub-local audit, deliberately NOT mirrored: hub_db_sync's HUB_STATE_TABLES carries
-- state_checkpoints and anchor_reward_attestations only, and every sibling marker table
-- (oracle_published_rounds, attest_published_requests, anchor_published_checkpoints) is
-- likewise absent from the mirror lists, so HUB_SCHEMA_VERSION does not move for it.
