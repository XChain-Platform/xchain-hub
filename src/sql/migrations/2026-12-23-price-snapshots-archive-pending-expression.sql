-- xchain:migration mode=manual
-- xchain:runbook
-- Historical rows do not retain enough local provenance to distinguish an unchanged
-- landing from one the old generated expression failed to notice. Refuse the retired
-- repair instead of stamping current anchors or making the full archive pending again.

SIGNAL SQLSTATE '45000'
    SET MESSAGE_TEXT = 'cannot prove archived landing anchors; no rows changed';
