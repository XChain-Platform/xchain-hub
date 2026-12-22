CREATE TABLE IF NOT EXISTS anchor_row_quarantine (
    network VARCHAR(32) NOT NULL,
    kind VARCHAR(32) NOT NULL,
    row_key VARCHAR(512) NOT NULL,
    row_hash CHAR(64) NOT NULL,
    reason VARCHAR(1024) NOT NULL,
    first_seen DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    last_seen DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    attempts INT UNSIGNED NOT NULL DEFAULT 1,
    released_at DATETIME NULL,
    PRIMARY KEY (network, kind, row_key),
    INDEX idx_anchor_row_quarantine_due (network, released_at, last_seen)
);
