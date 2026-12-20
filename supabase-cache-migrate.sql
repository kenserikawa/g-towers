-- =============================================================
-- Cache & Scalability Migration
-- Run in: Dashboard → SQL Editor → New query
-- =============================================================

-- 1. Add updated_at column to pins (if missing)
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_name = 'pins' AND column_name = 'updated_at'
  ) THEN
    ALTER TABLE pins ADD COLUMN updated_at timestamptz DEFAULT now();
  END IF;
END $$;

-- 2. Backfill updated_at for existing rows
UPDATE pins SET updated_at = COALESCE(created_at, now()) WHERE updated_at IS NULL;

-- 3. Auto-update trigger for updated_at
CREATE OR REPLACE FUNCTION set_updated_at()
RETURNS trigger AS $$
BEGIN
  NEW.updated_at = now();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_pins_updated_at ON pins;
CREATE TRIGGER trg_pins_updated_at
  BEFORE UPDATE ON pins
  FOR EACH ROW
  EXECUTE FUNCTION set_updated_at();

-- 4. Indexes for viewport queries and delta sync
CREATE INDEX IF NOT EXISTS idx_pins_lat ON pins (lat);
CREATE INDEX IF NOT EXISTS idx_pins_lng ON pins (lng);
CREATE INDEX IF NOT EXISTS idx_pins_updated_at ON pins (updated_at);
