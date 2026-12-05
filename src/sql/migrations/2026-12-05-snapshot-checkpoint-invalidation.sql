-- xchain:migration mode=auto
-- Preserve invalid snapshot checkpoints while allowing one replacement at the same height.

ALTER TABLE `snapshot_checkpoints`
    ADD COLUMN IF NOT EXISTS `invalidated_at` DATETIME NULL DEFAULT NULL,
    ADD COLUMN IF NOT EXISTS `active_block_index` BIGINT UNSIGNED
        GENERATED ALWAYS AS (IF(invalidated_at IS NULL, block_index, NULL)) STORED,
    DROP INDEX IF EXISTS `uq_snap_ckpt`,
    ADD UNIQUE INDEX IF NOT EXISTS `uq_snap_ckpt_active`
        (`chain`, `network`, `active_block_index`);
