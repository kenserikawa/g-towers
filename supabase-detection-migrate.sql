-- =============================================================
-- Detection Metadata Migration
-- Adds AI detection fields to pins table
-- Run in: Dashboard → SQL Editor → New query
-- =============================================================

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name='pins' AND column_name='detection_source') THEN
    ALTER TABLE pins ADD COLUMN detection_source text DEFAULT 'manual';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name='pins' AND column_name='detection_confidence') THEN
    ALTER TABLE pins ADD COLUMN detection_confidence double precision;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name='pins' AND column_name='detection_model') THEN
    ALTER TABLE pins ADD COLUMN detection_model text;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name='pins' AND column_name='confirmed_by_user') THEN
    ALTER TABLE pins ADD COLUMN confirmed_by_user boolean DEFAULT true;
  END IF;
END $$;

-- Constraints
DO $$ BEGIN
  ALTER TABLE pins ADD CONSTRAINT chk_detection_source
    CHECK (detection_source IN ('manual', 'streetview_scan', 'opencellid_scan'));
  EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  ALTER TABLE pins ADD CONSTRAINT chk_detection_confidence
    CHECK (detection_confidence IS NULL OR detection_confidence BETWEEN 0 AND 1);
  EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
