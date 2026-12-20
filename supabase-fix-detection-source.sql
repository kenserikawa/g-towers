-- HOTFIX: Add 'opencellid_scan' to detection_source constraint
-- Run in: Supabase Dashboard → SQL Editor

ALTER TABLE pins DROP CONSTRAINT IF EXISTS chk_detection_source;
ALTER TABLE pins ADD CONSTRAINT chk_detection_source
  CHECK (detection_source IN ('manual', 'streetview_scan', 'opencellid_scan'));
