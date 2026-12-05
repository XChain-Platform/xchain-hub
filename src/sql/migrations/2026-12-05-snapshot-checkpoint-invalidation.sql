-- xchain:migration mode=auto
-- Preserve invalid snapshot checkpoints while allowing one replacement at the same height.
-- Skip a hub that has no table yet (v0.23.4): the base schema creates it with these columns at boot.

ALTER TABLE IF EXISTS `snapshot_checkpoints`
    ADD COLUMN IF NOT EXISTS `invalidated_at` DATETIME NULL DEFAULT NULL,
    ADD COLUMN IF NOT EXISTS `active_block_index` BIGINT UNSIGNED
        GENERATED ALWAYS AS (IF(invalidated_at IS NULL, block_index, NULL)) STORED,
    DROP INDEX IF EXISTS `uq_snap_ckpt`,
    ADD UNIQUE INDEX IF NOT EXISTS `uq_snap_ckpt_active`
        (`chain`, `network`, `active_block_index`);
