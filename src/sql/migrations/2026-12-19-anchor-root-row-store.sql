-- xchain:migration mode=auto

-- verifyTables creates both new base tables before runMigrations. These restatements
-- make their read paths explicit in the dated ledger and repair a table imported
-- without the secondary indexes.
ALTER TABLE anchor_root_batches
    ADD INDEX IF NOT EXISTS idx_anchor_root_status (network, status, updated_at),
    ADD INDEX IF NOT EXISTS idx_anchor_root_author_batch (network, author, batch_seq);

ALTER TABLE anchor_root_rows
    ADD INDEX IF NOT EXISTS idx_anchor_root_row_key (network, kind, row_key);
