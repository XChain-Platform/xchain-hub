-- xchain:migration mode=auto

-- MariaDB 10.11 can build these secondary indexes online. Explicitly refuse a
-- copying algorithm or write lock so a fleet migration fails closed instead of
-- blocking anchor ingestion.
ALTER TABLE state_checkpoints
    ADD INDEX IF NOT EXISTS idx_sc_network_anchor (network, anchor_txid, chain, checkpoint_seq),
    ADD INDEX IF NOT EXISTS idx_sc_network_created (network, created_at, id),
    ALGORITHM=INPLACE, LOCK=NONE;

ALTER TABLE anchor_root_batches
    ADD INDEX IF NOT EXISTS idx_anchor_root_status_id (network, status, id),
    ADD INDEX IF NOT EXISTS idx_anchor_root_author_status_seq (network, author, status, batch_seq, id),
    ADD INDEX IF NOT EXISTS idx_anchor_root_settled (network, status, author, batch_seq),
    ALGORITHM=INPLACE, LOCK=NONE;

ALTER TABLE anchor_published_checkpoints
    ADD INDEX IF NOT EXISTS idx_apc_network_sent (network, sent_at, txid),
    ALGORITHM=INPLACE, LOCK=NONE;
