-- =============================================================
-- LEADERBOARD & ACCURACY SYSTEM — Phase 1
-- Run this ONCE in Supabase SQL Editor
-- =============================================================

-- -------------------------------------------------------------
-- SECTION 1: Tables + RLS
-- -------------------------------------------------------------

BEGIN;

CREATE TABLE IF NOT EXISTS user_stats (
  user_id             UUID PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  total_score         INT DEFAULT 0,
  total_pins          INT DEFAULT 0,
  verified_pins       INT DEFAULT 0,
  disputed_pins       INT DEFAULT 0,
  total_photos        INT DEFAULT 0,
  accuracy_multiplier FLOAT DEFAULT 1.0,
  rank_label          TEXT DEFAULT 'OBSERVER',
  updated_at          TIMESTAMPTZ DEFAULT now()
);

CREATE TABLE IF NOT EXISTS score_events (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id     UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  event_type  TEXT NOT NULL,
  points      INT NOT NULL,
  pin_id      UUID REFERENCES pins(id) ON DELETE SET NULL,
  metadata    JSONB,
  created_at  TIMESTAMPTZ DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_score_events_user ON score_events(user_id);
CREATE INDEX IF NOT EXISTS idx_score_events_weekly ON score_events(created_at, user_id);

ALTER TABLE user_stats ENABLE ROW LEVEL SECURITY;
CREATE POLICY "user_stats_read" ON user_stats
  FOR SELECT TO authenticated USING (true);

ALTER TABLE score_events ENABLE ROW LEVEL SECURITY;
CREATE POLICY "score_events_read_own" ON score_events
  FOR SELECT TO authenticated USING (user_id = auth.uid());

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE tablename = 'pins' AND policyname = 'Authenticated verify and dispute pins'
  ) THEN
    CREATE POLICY "Authenticated verify and dispute pins" ON pins
      FOR UPDATE TO authenticated
      USING (auth.uid() IS NOT NULL)
      WITH CHECK (auth.uid() IS NOT NULL);
  END IF;
END $$;

COMMIT;

-- -------------------------------------------------------------
-- SECTION 2: recalc_rank helper
-- -------------------------------------------------------------

CREATE OR REPLACE FUNCTION recalc_rank(p_user_id UUID)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER SET search_path = public
AS $$
DECLARE
  v_total_pins INT;
  v_verified   INT;
  v_disputed   INT;
  v_score      INT;
  v_accuracy   FLOAT;
  v_multiplier FLOAT;
  v_effective  FLOAT;
  v_rank       TEXT;
BEGIN
  SELECT total_pins, verified_pins, disputed_pins, total_score
  INTO v_total_pins, v_verified, v_disputed, v_score
  FROM user_stats WHERE user_id = p_user_id;

  IF v_total_pins IS NULL OR v_total_pins = 0 THEN
    UPDATE user_stats
    SET accuracy_multiplier = 1.0, rank_label = 'OBSERVER', updated_at = now()
    WHERE user_id = p_user_id;
    RETURN;
  END IF;

  v_accuracy := (v_verified::FLOAT / v_total_pins) - ((v_disputed::FLOAT / v_total_pins) * 1.5);

  IF v_accuracy >= 0.8 THEN v_multiplier := 1.5;
  ELSIF v_accuracy >= 0.6 THEN v_multiplier := 1.25;
  ELSIF v_accuracy >= 0.4 THEN v_multiplier := 1.0;
  ELSIF v_accuracy >= 0.2 THEN v_multiplier := 0.85;
  ELSE v_multiplier := 0.7;
  END IF;

  v_effective := v_score * v_multiplier;

  IF v_effective >= 15000 THEN v_rank := 'ELITE MAPPER';
  ELSIF v_effective >= 5000 THEN v_rank := 'TRUSTED AGENT';
  ELSIF v_effective >= 1500 THEN v_rank := 'ANALYST';
  ELSIF v_effective >= 500 THEN v_rank := 'SURVEYOR';
  ELSIF v_effective >= 100 THEN v_rank := 'FIELD TECH';
  ELSE v_rank := 'OBSERVER';
  END IF;

  UPDATE user_stats
  SET accuracy_multiplier = v_multiplier, rank_label = v_rank, updated_at = now()
  WHERE user_id = p_user_id;
END;
$$;

-- -------------------------------------------------------------
-- SECTION 3: on_pin_insert trigger
-- -------------------------------------------------------------

CREATE OR REPLACE FUNCTION on_pin_insert()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER SET search_path = public
AS $$
DECLARE
  v_points INT := 0;
  v_meta JSONB;
BEGIN
  v_meta := jsonb_build_object('lat', NEW.lat, 'lng', NEW.lng);

  INSERT INTO user_stats (user_id) VALUES (NEW.created_by)
  ON CONFLICT (user_id) DO NOTHING;

  INSERT INTO score_events (user_id, event_type, points, pin_id, metadata)
  VALUES (NEW.created_by, 'pin_created', 10, NEW.id, v_meta);
  v_points := v_points + 10;

  IF NEW.detection_source = 'opencellid_scan' THEN
    INSERT INTO score_events (user_id, event_type, points, pin_id, metadata)
    VALUES (NEW.created_by, 'scan_confirmed', 15, NEW.id, v_meta);
    v_points := v_points + 15;
  END IF;

  IF NEW.frequency_ghz IS NOT NULL THEN
    INSERT INTO score_events (user_id, event_type, points, pin_id, metadata)
    VALUES (NEW.created_by, 'has_frequency', 20, NEW.id, v_meta);
    v_points := v_points + 20;
  END IF;

  IF NEW.power_dbm IS NOT NULL THEN
    INSERT INTO score_events (user_id, event_type, points, pin_id, metadata)
    VALUES (NEW.created_by, 'has_power_dbm', 15, NEW.id, v_meta);
    v_points := v_points + 15;
  END IF;

  IF NEW.cell_id IS NOT NULL THEN
    INSERT INTO score_events (user_id, event_type, points, pin_id, metadata)
    VALUES (NEW.created_by, 'has_cell_id', 20, NEW.id, v_meta);
    v_points := v_points + 20;
  END IF;

  IF NEW.measurement_device IS NOT NULL THEN
    INSERT INTO score_events (user_id, event_type, points, pin_id, metadata)
    VALUES (NEW.created_by, 'has_measurement_device', 10, NEW.id, v_meta);
    v_points := v_points + 10;
  END IF;

  IF NEW.radius_m IS NOT NULL THEN
    INSERT INTO score_events (user_id, event_type, points, pin_id, metadata)
    VALUES (NEW.created_by, 'has_radius', 10, NEW.id, v_meta);
    v_points := v_points + 10;
  END IF;

  UPDATE user_stats
  SET total_score = total_score + v_points,
      total_pins = total_pins + 1,
      updated_at = now()
  WHERE user_id = NEW.created_by;

  PERFORM recalc_rank(NEW.created_by);
  RETURN NEW;
END;
$$;

CREATE TRIGGER trigger_pin_insert
AFTER INSERT ON pins
FOR EACH ROW EXECUTE FUNCTION on_pin_insert();

-- -------------------------------------------------------------
-- SECTION 4: on_pin_update trigger
-- -------------------------------------------------------------

CREATE OR REPLACE FUNCTION on_pin_update()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER SET search_path = public
AS $$
DECLARE
  v_points INT := 0;
  v_meta JSONB;
BEGIN
  v_meta := jsonb_build_object('lat', NEW.lat, 'lng', NEW.lng);

  INSERT INTO user_stats (user_id) VALUES (NEW.created_by)
  ON CONFLICT (user_id) DO NOTHING;

  IF OLD.frequency_ghz IS NULL AND NEW.frequency_ghz IS NOT NULL THEN
    INSERT INTO score_events (user_id, event_type, points, pin_id, metadata)
    VALUES (NEW.created_by, 'has_frequency', 20, NEW.id, v_meta);
    v_points := v_points + 20;
  END IF;

  IF OLD.power_dbm IS NULL AND NEW.power_dbm IS NOT NULL THEN
    INSERT INTO score_events (user_id, event_type, points, pin_id, metadata)
    VALUES (NEW.created_by, 'has_power_dbm', 15, NEW.id, v_meta);
    v_points := v_points + 15;
  END IF;

  IF OLD.cell_id IS NULL AND NEW.cell_id IS NOT NULL THEN
    INSERT INTO score_events (user_id, event_type, points, pin_id, metadata)
    VALUES (NEW.created_by, 'has_cell_id', 20, NEW.id, v_meta);
    v_points := v_points + 20;
  END IF;

  IF OLD.measurement_device IS NULL AND NEW.measurement_device IS NOT NULL THEN
    INSERT INTO score_events (user_id, event_type, points, pin_id, metadata)
    VALUES (NEW.created_by, 'has_measurement_device', 10, NEW.id, v_meta);
    v_points := v_points + 10;
  END IF;

  IF OLD.radius_m IS NULL AND NEW.radius_m IS NOT NULL THEN
    INSERT INTO score_events (user_id, event_type, points, pin_id, metadata)
    VALUES (NEW.created_by, 'has_radius', 10, NEW.id, v_meta);
    v_points := v_points + 10;
  END IF;

  IF (OLD.verified IS NOT TRUE) AND (NEW.verified IS TRUE) THEN
    INSERT INTO score_events (user_id, event_type, points, pin_id, metadata)
    VALUES (NEW.created_by, 'pin_verified', 50, NEW.id, v_meta);
    v_points := v_points + 50;
    UPDATE user_stats SET verified_pins = verified_pins + 1 WHERE user_id = NEW.created_by;
  END IF;

  IF (OLD.dispute_flag IS NOT TRUE) AND (NEW.dispute_flag IS TRUE) THEN
    INSERT INTO score_events (user_id, event_type, points, pin_id, metadata)
    VALUES (NEW.created_by, 'pin_disputed', -20, NEW.id, v_meta);
    v_points := v_points - 20;
    UPDATE user_stats SET disputed_pins = disputed_pins + 1 WHERE user_id = NEW.created_by;
  END IF;

  IF (OLD.dispute_flag IS TRUE) AND (NEW.dispute_flag IS NOT TRUE) THEN
    INSERT INTO score_events (user_id, event_type, points, pin_id, metadata)
    VALUES (NEW.created_by, 'dispute_resolved', 30, NEW.id, v_meta);
    v_points := v_points + 30;
    UPDATE user_stats SET disputed_pins = GREATEST(disputed_pins - 1, 0) WHERE user_id = NEW.created_by;
  END IF;

  IF v_points != 0 THEN
    UPDATE user_stats
    SET total_score = total_score + v_points, updated_at = now()
    WHERE user_id = NEW.created_by;

    PERFORM recalc_rank(NEW.created_by);
  END IF;

  RETURN NEW;
END;
$$;

CREATE TRIGGER trigger_pin_update
AFTER UPDATE ON pins
FOR EACH ROW EXECUTE FUNCTION on_pin_update();

-- -------------------------------------------------------------
-- SECTION 5: on_photo_insert trigger
-- -------------------------------------------------------------

CREATE OR REPLACE FUNCTION on_photo_insert()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER SET search_path = public
AS $$
DECLARE
  v_count INT;
BEGIN
  INSERT INTO user_stats (user_id) VALUES (NEW.created_by)
  ON CONFLICT (user_id) DO NOTHING;

  SELECT count(*) INTO v_count
  FROM pin_photos WHERE pin_id = NEW.pin_id;

  IF v_count <= 3 THEN
    INSERT INTO score_events (user_id, event_type, points, pin_id)
    VALUES (NEW.created_by, 'has_photo', 15, NEW.pin_id);

    UPDATE user_stats
    SET total_score = total_score + 15,
        total_photos = total_photos + 1,
        updated_at = now()
    WHERE user_id = NEW.created_by;

    PERFORM recalc_rank(NEW.created_by);
  END IF;

  RETURN NEW;
END;
$$;

CREATE TRIGGER trigger_photo_insert
AFTER INSERT ON pin_photos
FOR EACH ROW EXECUTE FUNCTION on_photo_insert();

-- -------------------------------------------------------------
-- SECTION 6: RPC functions
-- -------------------------------------------------------------

CREATE OR REPLACE FUNCTION get_leaderboard_all_time(p_limit INT DEFAULT 50)
RETURNS TABLE (
  user_id UUID, display_name TEXT, total_score INT,
  accuracy_multiplier FLOAT, rank_label TEXT,
  total_pins INT, verified_pins INT, disputed_pins INT, total_photos INT
)
LANGUAGE plpgsql
SECURITY DEFINER SET search_path = public
AS $$
BEGIN
  RETURN QUERY
  SELECT us.user_id, p.display_name, us.total_score,
         us.accuracy_multiplier, us.rank_label,
         us.total_pins, us.verified_pins, us.disputed_pins, us.total_photos
  FROM user_stats us
  JOIN profiles p ON p.id = us.user_id
  ORDER BY (us.total_score * us.accuracy_multiplier) DESC
  LIMIT p_limit;
END;
$$;

CREATE OR REPLACE FUNCTION get_leaderboard_weekly(p_limit INT DEFAULT 50)
RETURNS TABLE (
  user_id UUID, display_name TEXT, week_score BIGINT,
  accuracy_multiplier FLOAT, rank_label TEXT,
  total_pins INT, verified_pins INT, disputed_pins INT, total_photos INT
)
LANGUAGE plpgsql
SECURITY DEFINER SET search_path = public
AS $$
BEGIN
  RETURN QUERY
  SELECT se.user_id, p.display_name, SUM(se.points)::BIGINT as week_score,
         us.accuracy_multiplier, us.rank_label,
         us.total_pins, us.verified_pins, us.disputed_pins, us.total_photos
  FROM score_events se
  JOIN profiles p ON p.id = se.user_id
  JOIN user_stats us ON us.user_id = se.user_id
  WHERE se.created_at >= now() - interval '7 days'
  GROUP BY se.user_id, p.display_name, us.accuracy_multiplier, us.rank_label,
           us.total_pins, us.verified_pins, us.disputed_pins, us.total_photos
  ORDER BY (SUM(se.points) * us.accuracy_multiplier) DESC
  LIMIT p_limit;
END;
$$;

CREATE OR REPLACE FUNCTION get_my_recent_activity(p_limit INT DEFAULT 10)
RETURNS TABLE (
  event_type TEXT, points INT, pin_name TEXT, created_at TIMESTAMPTZ
)
LANGUAGE plpgsql
SECURITY DEFINER SET search_path = public
AS $$
BEGIN
  RETURN QUERY
  SELECT se.event_type, se.points, pi.name as pin_name, se.created_at
  FROM score_events se
  LEFT JOIN pins pi ON pi.id = se.pin_id
  WHERE se.user_id = auth.uid()
  ORDER BY se.created_at DESC
  LIMIT p_limit;
END;
$$;

-- -------------------------------------------------------------
-- SECTION 7: Profiles migration
-- -------------------------------------------------------------

BEGIN;

UPDATE profiles
SET display_name = 'USER_' || SUBSTR(id::text, 1, 8)
WHERE display_name IS NULL;

UPDATE profiles
SET display_name = UPPER(
  REGEXP_REPLACE(
    REGEXP_REPLACE(SPLIT_PART(display_name, '@', 1), '[^a-zA-Z0-9_]', '_', 'g'),
    '_{2,}', '_', 'g'
  )
);

UPDATE profiles
SET display_name = display_name || '_' || SUBSTR(id::text, 1, 4)
WHERE LENGTH(display_name) < 3;

UPDATE profiles
SET display_name = SUBSTR(display_name, 1, 20)
WHERE LENGTH(display_name) > 20;

DO $$
DECLARE
  rec RECORD;
  v_suffix INT;
  v_new_name TEXT;
BEGIN
  FOR rec IN
    SELECT id, display_name,
           ROW_NUMBER() OVER (PARTITION BY display_name ORDER BY id) as rn
    FROM profiles
    WHERE display_name IN (
      SELECT display_name FROM profiles GROUP BY display_name HAVING count(*) > 1
    )
  LOOP
    IF rec.rn > 1 THEN
      v_suffix := rec.rn;
      v_new_name := SUBSTR(rec.display_name, 1, 20 - LENGTH(v_suffix::text) - 1) || '_' || v_suffix;
      UPDATE profiles SET display_name = v_new_name WHERE id = rec.id;
    END IF;
  END LOOP;
END $$;

ALTER TABLE profiles
  ADD CONSTRAINT profiles_display_name_unique UNIQUE (display_name),
  ADD CONSTRAINT profiles_display_name_format CHECK (display_name ~ '^[A-Z0-9_]{3,20}$');

CREATE OR REPLACE FUNCTION create_profile_on_signup()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER SET search_path = public
AS $$
DECLARE
  raw_name TEXT;
  clean_name TEXT;
  final_name TEXT;
  suffix INT := 0;
BEGIN
  raw_name := SPLIT_PART(NEW.email, '@', 1);
  clean_name := UPPER(REGEXP_REPLACE(
    REGEXP_REPLACE(raw_name, '[^a-zA-Z0-9_]', '_', 'g'),
    '_{2,}', '_', 'g'
  ));
  IF LENGTH(clean_name) < 3 THEN
    clean_name := clean_name || '_' || SUBSTR(NEW.id::text, 1, 4);
  END IF;
  IF LENGTH(clean_name) > 20 THEN
    clean_name := SUBSTR(clean_name, 1, 20);
  END IF;

  final_name := clean_name;
  LOOP
    BEGIN
      INSERT INTO profiles (id, display_name, role)
      VALUES (NEW.id, final_name, 'contributor');
      EXIT;
    EXCEPTION WHEN unique_violation THEN
      suffix := suffix + 1;
      final_name := SUBSTR(clean_name, 1, 20 - LENGTH(suffix::text) - 1) || '_' || suffix;
    END;
  END LOOP;

  RETURN NEW;
END;
$$;

COMMIT;

-- -------------------------------------------------------------
-- SECTION 8: Retroactive scoring
-- -------------------------------------------------------------

BEGIN;

DO $$
DECLARE
  pin RECORD;
  photo RECORD;
  v_points INT;
  v_pin_photo_count INT;
  v_meta JSONB;
BEGIN
  FOR pin IN SELECT * FROM pins LOOP
    v_points := 0;
    v_meta := jsonb_build_object('lat', pin.lat, 'lng', pin.lng, 'retroactive', true);

    INSERT INTO user_stats (user_id) VALUES (pin.created_by)
    ON CONFLICT (user_id) DO NOTHING;

    INSERT INTO score_events (user_id, event_type, points, pin_id, metadata)
    VALUES (pin.created_by, 'pin_created', 10, pin.id, v_meta);
    v_points := v_points + 10;

    IF pin.detection_source = 'opencellid_scan' THEN
      INSERT INTO score_events (user_id, event_type, points, pin_id, metadata)
      VALUES (pin.created_by, 'scan_confirmed', 15, pin.id, v_meta);
      v_points := v_points + 15;
    END IF;

    IF pin.frequency_ghz IS NOT NULL THEN
      INSERT INTO score_events (user_id, event_type, points, pin_id, metadata)
      VALUES (pin.created_by, 'has_frequency', 20, pin.id, v_meta);
      v_points := v_points + 20;
    END IF;
    IF pin.power_dbm IS NOT NULL THEN
      INSERT INTO score_events (user_id, event_type, points, pin_id, metadata)
      VALUES (pin.created_by, 'has_power_dbm', 15, pin.id, v_meta);
      v_points := v_points + 15;
    END IF;
    IF pin.cell_id IS NOT NULL THEN
      INSERT INTO score_events (user_id, event_type, points, pin_id, metadata)
      VALUES (pin.created_by, 'has_cell_id', 20, pin.id, v_meta);
      v_points := v_points + 20;
    END IF;
    IF pin.measurement_device IS NOT NULL THEN
      INSERT INTO score_events (user_id, event_type, points, pin_id, metadata)
      VALUES (pin.created_by, 'has_measurement_device', 10, pin.id, v_meta);
      v_points := v_points + 10;
    END IF;
    IF pin.radius_m IS NOT NULL THEN
      INSERT INTO score_events (user_id, event_type, points, pin_id, metadata)
      VALUES (pin.created_by, 'has_radius', 10, pin.id, v_meta);
      v_points := v_points + 10;
    END IF;

    -- Photos (capped at 3 per pin, credited to photo uploader)
    v_pin_photo_count := 0;
    FOR photo IN
      SELECT created_by FROM pin_photos WHERE pin_id = pin.id ORDER BY created_at LIMIT 3
    LOOP
      v_pin_photo_count := v_pin_photo_count + 1;
      INSERT INTO score_events (user_id, event_type, points, pin_id, metadata)
      VALUES (photo.created_by, 'has_photo', 15, pin.id, v_meta);

      INSERT INTO user_stats (user_id) VALUES (photo.created_by)
      ON CONFLICT (user_id) DO NOTHING;
      UPDATE user_stats
      SET total_score = total_score + 15,
          total_photos = total_photos + 1,
          updated_at = now()
      WHERE user_id = photo.created_by;
    END LOOP;

    UPDATE user_stats
    SET total_score = total_score + v_points,
        total_pins = total_pins + 1,
        updated_at = now()
    WHERE user_id = pin.created_by;

  END LOOP;

  FOR pin IN SELECT DISTINCT user_id FROM user_stats LOOP
    PERFORM recalc_rank(pin.user_id);
  END LOOP;
END $$;

COMMIT;
