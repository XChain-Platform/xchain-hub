-- xchain:migration mode=auto
ALTER TABLE anchor_row_quarantine
    ADD INDEX IF NOT EXISTS idx_anchor_row_quarantine_due (network, released_at, last_seen);
