-- Record when a buried checkpoint anchor is final so later sweeps skip its encoder lookup.
-- Applied at boot, never manual: the publish path's marker writes name this column, so a
-- hub running the new code without it would fail every anchor.

ALTER TABLE `anchor_published_checkpoints`
    ADD COLUMN IF NOT EXISTS `settled_at` DATETIME NULL DEFAULT NULL;
