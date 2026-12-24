-- xchain:migration mode=auto

-- Preserve an archive round's original content identity and local bookkeeping so a
-- restart can finish its mined head without rebuilding under a different batch seq.
ALTER TABLE anchor_published_archives
    ADD COLUMN IF NOT EXISTS resume_json LONGTEXT NULL AFTER settled_at,
    ADD COLUMN IF NOT EXISTS send_json LONGTEXT NULL AFTER resume_json,
    ADD COLUMN IF NOT EXISTS search_json TEXT NULL AFTER send_json,
    ADD COLUMN IF NOT EXISTS record_at DATETIME NULL DEFAULT NULL AFTER search_json,
    ADD COLUMN IF NOT EXISTS backfilled_at DATETIME NULL DEFAULT NULL AFTER record_at,
    ADD COLUMN IF NOT EXISTS finalized_at DATETIME NULL DEFAULT NULL AFTER backfilled_at,
    ADD COLUMN IF NOT EXISTS rewarded_at DATETIME NULL DEFAULT NULL AFTER finalized_at;
