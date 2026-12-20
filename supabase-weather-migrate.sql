-- Weather / RSSI correlation migration
-- Creates rssi_measurements table for logging multiple signal measurements
-- with weather snapshots per pin over time.

DO $$ BEGIN

-- Create rssi_measurements table
CREATE TABLE IF NOT EXISTS rssi_measurements (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  pin_id           UUID REFERENCES pins(id) ON DELETE CASCADE,
  owner_id         UUID REFERENCES auth.users(id),
  rssi_dbm         FLOAT NOT NULL,
  measured_at      TIMESTAMPTZ DEFAULT now(),

  -- Weather snapshot at time of measurement
  weather_code     INT,
  rain_mm          FLOAT DEFAULT 0,
  humidity_pct     FLOAT,
  cloud_cover_pct  FLOAT,

  CONSTRAINT valid_rssi CHECK (rssi_dbm BETWEEN -130 AND 0)
);

EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

-- Index for fast per-pin lookups
DO $$ BEGIN
  CREATE INDEX IF NOT EXISTS idx_rssi_measurements_pin_id ON rssi_measurements(pin_id);
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

-- Index for time-range queries
DO $$ BEGIN
  CREATE INDEX IF NOT EXISTS idx_rssi_measurements_measured_at ON rssi_measurements(measured_at);
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

-- RLS policies
ALTER TABLE rssi_measurements ENABLE ROW LEVEL SECURITY;

-- Authenticated users can read all measurements
DO $$ BEGIN
  CREATE POLICY "rssi_measurements_select" ON rssi_measurements
    FOR SELECT TO authenticated USING (true);
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

-- Authenticated users can insert their own measurements
DO $$ BEGIN
  CREATE POLICY "rssi_measurements_insert" ON rssi_measurements
    FOR INSERT TO authenticated
    WITH CHECK (auth.uid() = owner_id);
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

-- Users can delete their own measurements
DO $$ BEGIN
  CREATE POLICY "rssi_measurements_delete" ON rssi_measurements
    FOR DELETE TO authenticated
    USING (auth.uid() = owner_id);
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
