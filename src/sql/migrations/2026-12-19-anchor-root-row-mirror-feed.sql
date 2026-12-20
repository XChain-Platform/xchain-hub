-- xchain:migration mode=auto

-- The hub-DB mirror feed pages anchor_root_batches and anchor_root_rows by an integer id,
-- and every leaf hash is taken over the exact UTF-8 bytes of row_json, so a 4-byte
-- character must survive a store and read. alterTableForDrift cannot add an
-- AUTO_INCREMENT column (NOT NULL with no DEFAULT, and it needs its key in the same
-- statement), so a hub that created these tables before the feed gets both here.
ALTER TABLE `anchor_root_batches`
    ADD COLUMN IF NOT EXISTS `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
    ADD UNIQUE KEY IF NOT EXISTS `uq_anchor_root_batch_id` (`id`);

ALTER TABLE `anchor_root_rows`
    ADD COLUMN IF NOT EXISTS `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
    ADD UNIQUE KEY IF NOT EXISTS `uq_anchor_root_row_id` (`id`);

ALTER TABLE `anchor_root_batches` MODIFY `body_json` LONGTEXT CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL;

ALTER TABLE `anchor_root_rows` MODIFY `row_key` VARCHAR(512) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL;

ALTER TABLE `anchor_root_rows` MODIFY `row_json` LONGTEXT CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL;
