-- =============================================================
-- Validation Constraints Migration
-- Tightens DB constraints to match client-side rules
-- Run in: Dashboard → SQL Editor → New query
-- =============================================================

-- Drop old constraints that may conflict (ignore if they don't exist)
DO $$ BEGIN ALTER TABLE pins DROP CONSTRAINT IF EXISTS chk_name_length; EXCEPTION WHEN undefined_object THEN NULL; END $$;
DO $$ BEGIN ALTER TABLE pins DROP CONSTRAINT IF EXISTS chk_notes_length; EXCEPTION WHEN undefined_object THEN NULL; END $$;
DO $$ BEGIN ALTER TABLE pins DROP CONSTRAINT IF EXISTS chk_frequency; EXCEPTION WHEN undefined_object THEN NULL; END $$;
DO $$ BEGIN ALTER TABLE pins DROP CONSTRAINT IF EXISTS chk_power; EXCEPTION WHEN undefined_object THEN NULL; END $$;
DO $$ BEGIN ALTER TABLE pins DROP CONSTRAINT IF EXISTS chk_radius; EXCEPTION WHEN undefined_object THEN NULL; END $$;

-- Fix existing rows that violate the new tighter constraints
UPDATE pins SET name = LEFT(TRIM(name), 80) WHERE char_length(TRIM(name)) > 80;
UPDATE pins SET notes = LEFT(notes, 500) WHERE char_length(notes) > 500;
UPDATE pins SET power_dbm = 60 WHERE power_dbm IS NOT NULL AND power_dbm > 60;
UPDATE pins SET power_dbm = 0 WHERE power_dbm IS NOT NULL AND power_dbm < 0;
UPDATE pins SET frequency_ghz = NULL WHERE frequency_ghz IS NOT NULL AND (frequency_ghz < 0.1 OR frequency_ghz > 100);
UPDATE pins SET radius_m = NULL WHERE radius_m IS NOT NULL AND (radius_m < 10 OR radius_m > 50000);

-- Name: required, 1-80 chars (trimmed)
DO $$ BEGIN
  ALTER TABLE pins ADD CONSTRAINT chk_name_length CHECK (char_length(trim(name)) BETWEEN 1 AND 80);
  EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

-- Notes: max 500 chars
DO $$ BEGIN
  ALTER TABLE pins ADD CONSTRAINT chk_notes_length CHECK (char_length(notes) <= 500);
  EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

-- Frequency: 0.1 - 100 GHz (nullable)
DO $$ BEGIN
  ALTER TABLE pins ADD CONSTRAINT chk_frequency CHECK (frequency_ghz IS NULL OR frequency_ghz BETWEEN 0.1 AND 100);
  EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

-- Power: 0 - 60 dBm (nullable)
DO $$ BEGIN
  ALTER TABLE pins ADD CONSTRAINT chk_power CHECK (power_dbm IS NULL OR power_dbm BETWEEN 0 AND 60);
  EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

-- Radius: 10 - 50000 m (nullable)
DO $$ BEGIN
  ALTER TABLE pins ADD CONSTRAINT chk_radius CHECK (radius_m IS NULL OR radius_m BETWEEN 10 AND 50000);
  EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

-- lat/lng constraints already exist from earlier migrations (chk_lat, chk_lng)
-- status constraint already exists (chk_status)
-- cell_type constraint already exists (chk_cell_type)
