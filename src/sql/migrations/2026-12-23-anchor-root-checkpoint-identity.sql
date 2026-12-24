-- xchain:migration mode=auto

-- Row-root followers need the wrapper checkpoint identity after restart to ask the
-- indexer whether their durable signed body is already anchored.
ALTER TABLE anchor_root_batches
    ADD COLUMN IF NOT EXISTS chain VARCHAR(10) NULL AFTER network,
    ADD COLUMN IF NOT EXISTS block_index BIGINT UNSIGNED NULL AFTER chain,
    ADD COLUMN IF NOT EXISTS checkpoint_seq BIGINT UNSIGNED NULL AFTER block_index;
