-- =============================================================
-- Signal Parameters Migration
-- Adds coverage radius fields to pins table
-- Run in: Dashboard → SQL Editor → New query
-- =============================================================

-- 1. Add signal columns (if missing)
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name='pins' AND column_name='frequency_ghz') THEN
    ALTER TABLE pins ADD COLUMN frequency_ghz double precision;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name='pins' AND column_name='power_dbm') THEN
    ALTER TABLE pins ADD COLUMN power_dbm double precision;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name='pins' AND column_name='radius_m') THEN
    ALTER TABLE pins ADD COLUMN radius_m double precision;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name='pins' AND column_name='cell_type') THEN
    ALTER TABLE pins ADD COLUMN cell_type text;
  END IF;
END $$;

-- 2. CHECK constraints
DO $$ BEGIN
  ALTER TABLE pins ADD CONSTRAINT chk_frequency CHECK (frequency_ghz IS NULL OR frequency_ghz > 0);
  EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  ALTER TABLE pins ADD CONSTRAINT chk_power CHECK (power_dbm IS NULL OR power_dbm BETWEEN 0 AND 100);
  EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  ALTER TABLE pins ADD CONSTRAINT chk_radius CHECK (radius_m IS NULL OR radius_m BETWEEN 1 AND 50000);
  EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  ALTER TABLE pins ADD CONSTRAINT chk_cell_type CHECK (cell_type IS NULL OR cell_type IN ('macro', 'micro', 'small_cell'));
  EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
