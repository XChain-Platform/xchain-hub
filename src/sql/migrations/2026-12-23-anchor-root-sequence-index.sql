-- xchain:migration mode=auto

-- Same-sequence fencing is on the sign path. Keep it on one narrow range and
-- refuse a copying algorithm or write lock during fleet migration.
ALTER TABLE anchor_root_batches
    ADD INDEX IF NOT EXISTS idx_anchor_root_network_seq (network, batch_seq, status, id),
    ALGORITHM=INPLACE, LOCK=NONE;
