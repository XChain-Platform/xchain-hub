-- xchain:migration mode=auto

ALTER TABLE `configs`
    ADD COLUMN IF NOT EXISTS `write_seq` BIGINT UNSIGNED NOT NULL DEFAULT 0
        AFTER `param_value`;
