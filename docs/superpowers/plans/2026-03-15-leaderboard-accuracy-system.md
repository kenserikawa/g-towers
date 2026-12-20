# Leaderboard & Accuracy System Implementation Plan

> **For agentic workers:** REQUIRED: Use superpowers:subagent-driven-development (if subagents available) or superpowers:executing-plans to implement this plan. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add a gamified scoring system with Postgres triggers, a slide-in leaderboard panel, inline personal stats, and editable display names.

**Architecture:** All scoring happens server-side via `SECURITY DEFINER` Postgres triggers that write to `user_stats` and `score_events` tables. The frontend is a new `js/leaderboard.js` module that reads data via Supabase RPC functions and renders a right-side panel. Entry point is a new toggle in the tile-switcher sidebar.

**Tech Stack:** Supabase (Postgres triggers, RPC functions, RLS), vanilla JS ES6 modules, Leaflet, CSS

**Spec:** `docs/superpowers/specs/2026-03-15-leaderboard-accuracy-system-design.md`

---

## File Map

| File | Action | Responsibility |
|---|---|---|
| `supabase-leaderboard.sql` | CREATE | Tables, triggers, RPC functions, RLS, profiles migration, retroactive scoring |
| `js/leaderboard.js` | CREATE | Panel DOM, data fetching, filters, inline stats, name editing |
| `js/db.js` | MODIFY | Add `updateDisplayName()`, export `sb` for RPC calls |
| `js/providers.js` | MODIFY | Add leaderboard section + toggle to sidebar |
| `js/app.js` | MODIFY | Import + init leaderboard, close on signout |
| `css/app.css` | MODIFY | Leaderboard panel styles (desktop + mobile) |

---

## Chunk 1: Database Schema & Triggers

### Task 1: Create tables, RLS, and helper function

**Files:**
- Create: `supabase-leaderboard.sql`

- [ ] **Step 1: Write the schema SQL**

Create `supabase-leaderboard.sql` with the following content. This creates both tables, indexes, and RLS policies.

```sql
-- =============================================================
-- LEADERBOARD & ACCURACY SYSTEM — Phase 1
-- Run this ONCE in Supabase SQL Editor
-- =============================================================

BEGIN;

-- ---- Tables ----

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

-- ---- RLS ----

ALTER TABLE user_stats ENABLE ROW LEVEL SECURITY;
CREATE POLICY "user_stats_read" ON user_stats
  FOR SELECT TO authenticated USING (true);

ALTER TABLE score_events ENABLE ROW LEVEL SECURITY;
CREATE POLICY "score_events_read_own" ON score_events
  FOR SELECT TO authenticated USING (user_id = auth.uid());

-- Allow non-owners to update verify/dispute fields on pins
-- (supplements existing "Owner update pins" policy)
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
```

- [ ] **Step 2: Apply in Supabase SQL Editor**

Run the SQL above in the Supabase dashboard SQL Editor. Verify no errors.

- [ ] **Step 3: Commit**

```bash
git add supabase-leaderboard.sql
git commit -m "feat(db): add user_stats and score_events tables with RLS"
```

---

### Task 2: Create recalc_rank helper and scoring triggers

**Files:**
- Modify: `supabase-leaderboard.sql` (append)

- [ ] **Step 1: Write recalc_rank function**

Append to `supabase-leaderboard.sql`:

```sql
-- =============================================================
-- SCORING TRIGGERS
-- =============================================================

-- ---- Helper: recalculate rank + multiplier ----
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
```

- [ ] **Step 2: Write on_pin_insert trigger function**

Append to `supabase-leaderboard.sql`:

```sql
-- ---- Trigger: pin inserted ----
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

  -- Ensure user_stats row exists
  INSERT INTO user_stats (user_id) VALUES (NEW.created_by)
  ON CONFLICT (user_id) DO NOTHING;

  -- pin_created
  INSERT INTO score_events (user_id, event_type, points, pin_id, metadata)
  VALUES (NEW.created_by, 'pin_created', 10, NEW.id, v_meta);
  v_points := v_points + 10;

  -- scan_confirmed
  IF NEW.detection_source = 'opencellid_scan' THEN
    INSERT INTO score_events (user_id, event_type, points, pin_id, metadata)
    VALUES (NEW.created_by, 'scan_confirmed', 15, NEW.id, v_meta);
    v_points := v_points + 15;
  END IF;

  -- Data quality bonuses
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

  -- Update user_stats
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
```

- [ ] **Step 3: Write on_pin_update trigger function**

Append to `supabase-leaderboard.sql`:

```sql
-- ---- Trigger: pin updated ----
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

  -- Ensure user_stats row exists
  INSERT INTO user_stats (user_id) VALUES (NEW.created_by)
  ON CONFLICT (user_id) DO NOTHING;

  -- Data quality: award only when field goes NULL -> non-NULL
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

  -- Verification: false -> true
  IF (OLD.verified IS NOT TRUE) AND (NEW.verified IS TRUE) THEN
    INSERT INTO score_events (user_id, event_type, points, pin_id, metadata)
    VALUES (NEW.created_by, 'pin_verified', 50, NEW.id, v_meta);
    v_points := v_points + 50;
    UPDATE user_stats SET verified_pins = verified_pins + 1 WHERE user_id = NEW.created_by;
  END IF;

  -- Dispute: false -> true
  IF (OLD.dispute_flag IS NOT TRUE) AND (NEW.dispute_flag IS TRUE) THEN
    INSERT INTO score_events (user_id, event_type, points, pin_id, metadata)
    VALUES (NEW.created_by, 'pin_disputed', -20, NEW.id, v_meta);
    v_points := v_points - 20;
    UPDATE user_stats SET disputed_pins = disputed_pins + 1 WHERE user_id = NEW.created_by;
  END IF;

  -- Dispute resolved: true -> false
  IF (OLD.dispute_flag IS TRUE) AND (NEW.dispute_flag IS NOT TRUE) THEN
    INSERT INTO score_events (user_id, event_type, points, pin_id, metadata)
    VALUES (NEW.created_by, 'dispute_resolved', 30, NEW.id, v_meta);
    v_points := v_points + 30;
    UPDATE user_stats SET disputed_pins = GREATEST(disputed_pins - 1, 0) WHERE user_id = NEW.created_by;
  END IF;

  -- Apply accumulated points and recalc rank only if score changed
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
```

- [ ] **Step 4: Write on_photo_insert trigger function**

Append to `supabase-leaderboard.sql`:

```sql
-- ---- Trigger: photo added ----
CREATE OR REPLACE FUNCTION on_photo_insert()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER SET search_path = public
AS $$
DECLARE
  v_count INT;
BEGIN
  -- Ensure user_stats row exists
  INSERT INTO user_stats (user_id) VALUES (NEW.created_by)
  ON CONFLICT (user_id) DO NOTHING;

  -- Count photos for this pin (including the new one)
  SELECT count(*) INTO v_count
  FROM pin_photos WHERE pin_id = NEW.pin_id;

  -- Cap at 3 scored photos per pin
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
```

- [ ] **Step 5: Apply triggers in Supabase SQL Editor**

Run the appended SQL (everything from Task 2) in the Supabase dashboard.

- [ ] **Step 6: Commit**

```bash
git add supabase-leaderboard.sql
git commit -m "feat(db): add scoring triggers for pins, updates, and photos"
```

---

### Task 3: Create RPC functions for leaderboard queries

**Files:**
- Modify: `supabase-leaderboard.sql` (append)

- [ ] **Step 1: Write RPC functions**

Append to `supabase-leaderboard.sql`:

```sql
-- =============================================================
-- RPC FUNCTIONS (SECURITY DEFINER — bypass score_events RLS)
-- =============================================================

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
  ORDER BY week_score DESC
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

```

- [ ] **Step 2: Apply in Supabase SQL Editor**

Run the RPC functions SQL. Verify no errors.

- [ ] **Step 3: Commit**

```bash
git add supabase-leaderboard.sql
git commit -m "feat(db): add leaderboard RPC functions"
```

---

### Task 4: Migrate profiles display_name + retroactive scoring

**Files:**
- Modify: `supabase-leaderboard.sql` (append)

- [ ] **Step 1: Write profiles migration + retroactive scoring**

Append to `supabase-leaderboard.sql`:

```sql
-- =============================================================
-- PROFILES DISPLAY NAME MIGRATION
-- =============================================================

BEGIN;

-- Step 0: Assign default name for NULL display names
UPDATE profiles
SET display_name = 'USER_' || SUBSTR(id::text, 1, 8)
WHERE display_name IS NULL;

-- Step 1: Sanitize existing display names (strip email domain first)
UPDATE profiles
SET display_name = UPPER(
  REGEXP_REPLACE(
    REGEXP_REPLACE(SPLIT_PART(display_name, '@', 1), '[^a-zA-Z0-9_]', '_', 'g'),
    '_{2,}', '_', 'g'
  )
);

-- Step 2: Pad short names
UPDATE profiles
SET display_name = display_name || '_' || SUBSTR(id::text, 1, 4)
WHERE LENGTH(display_name) < 3;

-- Step 3: Truncate long names
UPDATE profiles
SET display_name = SUBSTR(display_name, 1, 20)
WHERE display_name IS NOT NULL AND LENGTH(display_name) > 20;

-- Step 4: Deduplicate collisions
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

-- Step 5: Add constraints (single statement for atomicity)
ALTER TABLE profiles
  ADD CONSTRAINT profiles_display_name_unique UNIQUE (display_name),
  ADD CONSTRAINT profiles_display_name_format CHECK (display_name ~ '^[A-Z0-9_]{3,20}$');

-- Step 6: Replace signup trigger to generate compliant names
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

-- =============================================================
-- RETROACTIVE SCORING (run AFTER triggers are installed)
-- =============================================================

BEGIN;

-- Score existing pins (bypass triggers — direct insert)
DO $$
DECLARE
  pin RECORD;
  v_points INT;
  v_photo_count INT;
  v_meta JSONB;
BEGIN
  FOR pin IN SELECT * FROM pins LOOP
    v_points := 0;
    v_meta := jsonb_build_object('lat', pin.lat, 'lng', pin.lng, 'retroactive', true);

    -- Ensure user_stats row
    INSERT INTO user_stats (user_id) VALUES (pin.created_by)
    ON CONFLICT (user_id) DO NOTHING;

    -- pin_created
    INSERT INTO score_events (user_id, event_type, points, pin_id, metadata)
    VALUES (pin.created_by, 'pin_created', 10, pin.id, v_meta);
    v_points := v_points + 10;

    -- scan_confirmed
    IF pin.detection_source = 'opencellid_scan' THEN
      INSERT INTO score_events (user_id, event_type, points, pin_id, metadata)
      VALUES (pin.created_by, 'scan_confirmed', 15, pin.id, v_meta);
      v_points := v_points + 15;
    END IF;

    -- Data quality bonuses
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
    DECLARE
      photo RECORD;
      v_pin_photo_count INT := 0;
    BEGIN
      FOR photo IN
        SELECT created_by FROM pin_photos WHERE pin_id = pin.id ORDER BY created_at LIMIT 3
      LOOP
        v_pin_photo_count := v_pin_photo_count + 1;
        INSERT INTO score_events (user_id, event_type, points, pin_id, metadata)
        VALUES (photo.created_by, 'has_photo', 15, pin.id, v_meta);

        -- Credit photo uploader (may differ from pin creator)
        INSERT INTO user_stats (user_id) VALUES (photo.created_by)
        ON CONFLICT (user_id) DO NOTHING;
        UPDATE user_stats
        SET total_score = total_score + 15,
            total_photos = total_photos + 1,
            updated_at = now()
        WHERE user_id = photo.created_by;
      END LOOP;
    END;

    -- Update user_stats (photos scored separately above to correct uploader)
    UPDATE user_stats
    SET total_score = total_score + v_points,
        total_pins = total_pins + 1,
        updated_at = now()
    WHERE user_id = pin.created_by;

  END LOOP;

  -- Recalc rank for all users
  FOR pin IN SELECT DISTINCT user_id FROM user_stats LOOP
    PERFORM recalc_rank(pin.user_id);
  END LOOP;
END $$;

COMMIT;
```

- [ ] **Step 2: Apply profiles migration in Supabase SQL Editor**

Run the profiles migration section first (`BEGIN` through `COMMIT` for profiles). Verify no constraint violations.

- [ ] **Step 3: Apply retroactive scoring in Supabase SQL Editor**

Run the retroactive scoring section. Verify `user_stats` rows are populated:

```sql
SELECT * FROM user_stats ORDER BY total_score DESC;
```

- [ ] **Step 4: Commit**

```bash
git add supabase-leaderboard.sql
git commit -m "feat(db): add profiles migration and retroactive scoring"
```

---

## Chunk 2: Frontend — DB Layer & Leaderboard Module

### Task 5: Add display name update function to db.js

**Files:**
- Modify: `js/db.js:291-304`

- [ ] **Step 1: Add updateDisplayName function**

Add before the `clearCachedProfile` line at the end of `js/db.js` (before line 304):

```js
export async function updateDisplayName(newName) {
  var uid = getCurrentUserId();
  if (!uid) throw new Error('Not authenticated');
  var { error } = await sb.from('profiles').update({ display_name: newName }).eq('id', uid);
  if (error) throw error;
  cachedProfile = null;
}
```

- [ ] **Step 2: Verify no syntax errors**

Open the app in browser, check console for import errors.

- [ ] **Step 3: Commit**

```bash
git add js/db.js
git commit -m "feat(db): add updateDisplayName function"
```

---

### Task 6: Create leaderboard.js module

**Files:**
- Create: `js/leaderboard.js`

- [ ] **Step 1: Write the leaderboard module**

Create `js/leaderboard.js`. All DOM manipulation uses safe methods (`createElement`, `textContent`, `appendChild`). No `innerHTML` usage.

```js
import { sb, getCurrentUserId, updateDisplayName } from './db.js';
import { showToast } from './ui.js';

let panelEl = null;
let listEl = null;
let expandedEl = null;
let nameInputEl = null;
let activeFilter = 'all_time';
let isOpen = false;

// ---- Rank thresholds (for progress bar) ----
var RANKS = [
  { label: 'OBSERVER', min: 0 },
  { label: 'FIELD TECH', min: 100 },
  { label: 'SURVEYOR', min: 500 },
  { label: 'ANALYST', min: 1500 },
  { label: 'TRUSTED AGENT', min: 5000 },
  { label: 'ELITE MAPPER', min: 15000 },
];

function getNextRank(effectiveScore) {
  for (var i = 0; i < RANKS.length; i++) {
    if (effectiveScore < RANKS[i].min) {
      return RANKS[i];
    }
  }
  return null;
}

function getRankProgress(effectiveScore, currentRankLabel) {
  var currentIdx = RANKS.findIndex(function (r) { return r.label === currentRankLabel; });
  if (currentIdx < 0) currentIdx = 0;
  var currentMin = RANKS[currentIdx].min;
  var nextRank = RANKS[currentIdx + 1];
  if (!nextRank) return 100;
  return Math.min(100, Math.round(((effectiveScore - currentMin) / (nextRank.min - currentMin)) * 100));
}

// ---- Format helpers ----
function fmtScore(n) {
  return n != null ? n.toLocaleString() : '0';
}

function fmtEventType(t) {
  var map = {
    'pin_created': 'PIN CREATED',
    'scan_confirmed': 'SCAN CONFIRMED',
    'has_frequency': 'FREQUENCY ADDED',
    'has_power_dbm': 'POWER ADDED',
    'has_cell_id': 'CELL ID ADDED',
    'has_measurement_device': 'DEVICE ADDED',
    'has_radius': 'RADIUS ADDED',
    'has_photo': 'PHOTO ADDED',
    'pin_verified': 'VERIFIED',
    'pin_disputed': 'DISPUTED',
    'dispute_resolved': 'DISPUTE OK',
  };
  return map[t] || t.toUpperCase().replace(/_/g, ' ');
}

function fmtDate(iso) {
  if (!iso) return '';
  var d = new Date(iso);
  return (d.getMonth() + 1).toString().padStart(2, '0') + '-' + d.getDate().toString().padStart(2, '0');
}

// ---- Safe DOM clear helper ----
function clearChildren(el) {
  while (el.firstChild) el.removeChild(el.firstChild);
}

// ---- Data fetching ----
async function fetchLeaderboard() {
  var fn = activeFilter === 'weekly' ? 'get_leaderboard_weekly' : 'get_leaderboard_all_time';
  var { data, error } = await sb.rpc(fn, { p_limit: 50 });
  if (error) { console.error('[leaderboard]', error); return []; }
  return data || [];
}

async function fetchMyActivity() {
  var { data, error } = await sb.rpc('get_my_recent_activity', { p_limit: 10 });
  if (error) { console.error('[leaderboard] activity:', error); return []; }
  return data || [];
}

// ---- Build panel DOM ----
function buildPanel() {
  panelEl = document.createElement('div');
  panelEl.className = 'leaderboard-panel';

  // Header
  var header = document.createElement('div');
  header.className = 'lb-header';
  var title = document.createElement('span');
  title.className = 'lb-title';
  title.textContent = '> LEADERBOARD';
  var closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className = 'lb-close';
  closeBtn.textContent = '[ \u00D7 ]';
  closeBtn.addEventListener('click', togglePanel);
  header.appendChild(title);
  header.appendChild(closeBtn);
  panelEl.appendChild(header);

  // Filters
  var filters = document.createElement('div');
  filters.className = 'lb-filters';

  var btnAll = document.createElement('button');
  btnAll.type = 'button';
  btnAll.className = 'lb-filter-btn active';
  btnAll.textContent = '\u25CF ALL TIME';
  btnAll.addEventListener('click', function () {
    activeFilter = 'all_time';
    btnAll.className = 'lb-filter-btn active';
    btnWeekly.className = 'lb-filter-btn';
    refreshList();
  });

  var btnWeekly = document.createElement('button');
  btnWeekly.type = 'button';
  btnWeekly.className = 'lb-filter-btn';
  btnWeekly.textContent = '\u25CB WEEKLY';
  btnWeekly.addEventListener('click', function () {
    activeFilter = 'weekly';
    btnWeekly.className = 'lb-filter-btn active';
    btnAll.className = 'lb-filter-btn';
    refreshList();
  });

  filters.appendChild(btnAll);
  filters.appendChild(btnWeekly);
  panelEl.appendChild(filters);

  // List container
  listEl = document.createElement('div');
  listEl.className = 'lb-list';
  panelEl.appendChild(listEl);

  // Edit name section (always at bottom)
  var nameSection = document.createElement('div');
  nameSection.className = 'lb-edit-name';
  var nameLabel = document.createElement('div');
  nameLabel.className = 'lb-edit-name-label';
  nameLabel.textContent = '> DISPLAY NAME';
  nameSection.appendChild(nameLabel);

  var nameRow = document.createElement('div');
  nameRow.className = 'lb-edit-name-row';
  nameInputEl = document.createElement('input');
  nameInputEl.type = 'text';
  nameInputEl.className = 'lb-name-input';
  nameInputEl.maxLength = 20;
  nameInputEl.readOnly = true;
  nameInputEl.addEventListener('input', function () {
    nameInputEl.value = nameInputEl.value.toUpperCase().replace(/[^A-Z0-9_]/g, '');
  });

  var nameEditBtn = document.createElement('button');
  nameEditBtn.type = 'button';
  nameEditBtn.className = 'lb-name-btn';
  nameEditBtn.textContent = 'EDIT';

  var nameError = document.createElement('div');
  nameError.className = 'lb-name-error';
  nameError.style.display = 'none';

  nameEditBtn.addEventListener('click', async function () {
    if (nameInputEl.readOnly) {
      nameInputEl.readOnly = false;
      nameInputEl.focus();
      nameEditBtn.textContent = 'SAVE';
    } else {
      var val = nameInputEl.value.trim();
      if (!/^[A-Z0-9_]{3,20}$/.test(val)) {
        nameError.textContent = '3-20 CHARS, A-Z 0-9 _ ONLY';
        nameError.style.display = '';
        return;
      }
      nameError.style.display = 'none';
      try {
        await updateDisplayName(val);
        nameInputEl.readOnly = true;
        nameEditBtn.textContent = 'EDIT';
        showToast('Display name updated.', 'success');
        refreshList();
      } catch (err) {
        var msg = err.message || 'Failed to update name';
        if (msg.includes('unique') || msg.includes('duplicate')) {
          msg = 'NAME ALREADY TAKEN';
        }
        nameError.textContent = msg.toUpperCase();
        nameError.style.display = '';
      }
    }
  });

  nameRow.appendChild(nameInputEl);
  nameRow.appendChild(nameEditBtn);
  nameSection.appendChild(nameRow);
  nameSection.appendChild(nameError);
  panelEl.appendChild(nameSection);

  document.body.appendChild(panelEl);
}

// ---- Render entries ----
async function refreshList() {
  if (!listEl) return;
  clearChildren(listEl);
  expandedEl = null;

  var entries = await fetchLeaderboard();
  var myId = getCurrentUserId();

  if (!entries.length) {
    var empty = document.createElement('div');
    empty.className = 'lb-empty';
    empty.textContent = '> NO DATA YET';
    listEl.appendChild(empty);
    return;
  }

  entries.forEach(function (entry, idx) {
    var rank = idx + 1;
    var isMe = entry.user_id === myId;
    var score = activeFilter === 'weekly'
      ? Math.round((entry.week_score || 0) * (entry.accuracy_multiplier || 1))
      : Math.round((entry.total_score || 0) * (entry.accuracy_multiplier || 1));
    var accuracyPct = entry.total_pins > 0
      ? Math.round(((entry.verified_pins || 0) / entry.total_pins) * 100)
      : 0;

    var row = document.createElement('div');
    row.className = 'lb-entry' + (isMe ? ' lb-entry-own' : '');

    // Top line: rank + name + score + multiplier
    var top = document.createElement('div');
    top.className = 'lb-entry-top';
    var rankSpan = document.createElement('span');
    rankSpan.className = 'lb-rank';
    rankSpan.textContent = '#' + String(rank).padStart(2, '0');
    var nameSpan = document.createElement('span');
    nameSpan.className = 'lb-name';
    nameSpan.textContent = ' ' + (entry.display_name || 'ANON');
    if (isMe) {
      var youTag = document.createElement('span');
      youTag.className = 'lb-you-tag';
      youTag.textContent = ' \u25BC YOU';
      nameSpan.appendChild(youTag);
    }
    var scoreSpan = document.createElement('span');
    scoreSpan.className = 'lb-score';
    scoreSpan.textContent = fmtScore(score) + ' PTS';
    var multSpan = document.createElement('span');
    multSpan.className = 'lb-mult';
    multSpan.textContent = (entry.accuracy_multiplier || 1).toFixed(2) + '\u00D7';

    top.appendChild(rankSpan);
    top.appendChild(nameSpan);
    top.appendChild(scoreSpan);
    top.appendChild(multSpan);
    row.appendChild(top);

    // Accuracy bar
    var barWrap = document.createElement('div');
    barWrap.className = 'lb-accuracy-bar';
    var barFill = document.createElement('div');
    barFill.className = 'lb-accuracy-fill';
    barFill.style.width = accuracyPct + '%';
    barWrap.appendChild(barFill);
    var barLabel = document.createElement('span');
    barLabel.className = 'lb-accuracy-label';
    barLabel.textContent = accuracyPct + '% ACCURACY';
    row.appendChild(barWrap);
    row.appendChild(barLabel);

    // Stats line
    var stats = document.createElement('div');
    stats.className = 'lb-entry-stats';
    stats.textContent = (entry.total_pins || 0) + ' PINS | ' +
      (entry.verified_pins || 0) + ' VERIFIED | ' +
      (entry.disputed_pins || 0) + ' DISPUTED';
    row.appendChild(stats);

    listEl.appendChild(row);

    // Own entry: click to expand
    if (isMe) {
      row.style.cursor = 'pointer';
      row.addEventListener('click', function () {
        if (expandedEl) {
          expandedEl.remove();
          expandedEl = null;
          return;
        }
        expandInline(entry, row);
      });

      // Set name input
      if (nameInputEl) {
        nameInputEl.value = entry.display_name || '';
      }
    }
  });
}

async function expandInline(entry, afterEl) {
  var effectiveScore = Math.round((entry.total_score || 0) * (entry.accuracy_multiplier || 1));
  var nextRank = getNextRank(effectiveScore);
  var progress = getRankProgress(effectiveScore, entry.rank_label || 'OBSERVER');

  expandedEl = document.createElement('div');
  expandedEl.className = 'lb-expanded';

  // Rank info
  var rankLine = document.createElement('div');
  rankLine.className = 'lb-exp-line';
  rankLine.textContent = 'RANK      : [' + (entry.rank_label || 'OBSERVER') + ']';
  expandedEl.appendChild(rankLine);

  if (nextRank) {
    var nextLine = document.createElement('div');
    nextLine.className = 'lb-exp-line';
    var toGo = nextRank.min - effectiveScore;
    nextLine.textContent = 'NEXT      : ' + nextRank.label + ' @ ' + fmtScore(nextRank.min);
    var toGoSpan = document.createElement('span');
    toGoSpan.className = 'lb-muted';
    toGoSpan.textContent = ' (' + fmtScore(toGo) + ' to go)';
    nextLine.appendChild(toGoSpan);
    expandedEl.appendChild(nextLine);
  }

  // Progress bar
  var progBar = document.createElement('div');
  progBar.className = 'lb-progress-bar';
  var progFill = document.createElement('div');
  progFill.className = 'lb-progress-fill';
  progFill.style.width = progress + '%';
  progBar.appendChild(progFill);
  expandedEl.appendChild(progBar);

  // Photos
  var photoLine = document.createElement('div');
  photoLine.className = 'lb-exp-line';
  photoLine.textContent = 'PHOTOS    : ' + (entry.total_photos || 0) + ' uploaded';
  expandedEl.appendChild(photoLine);

  // Recent activity
  var actTitle = document.createElement('div');
  actTitle.className = 'lb-exp-section';
  actTitle.textContent = '> RECENT';
  expandedEl.appendChild(actTitle);

  var activity = await fetchMyActivity();
  if (activity.length) {
    activity.forEach(function (evt) {
      var actRow = document.createElement('div');
      actRow.className = 'lb-activity-row';
      var pointsSpan = document.createElement('span');
      pointsSpan.className = evt.points >= 0 ? 'lb-points-pos' : 'lb-points-neg';
      pointsSpan.textContent = (evt.points >= 0 ? '+' : '') + evt.points;
      actRow.appendChild(pointsSpan);
      actRow.appendChild(document.createTextNode(
        ' ' + fmtEventType(evt.event_type) +
        (evt.pin_name ? ' \u2014 ' + evt.pin_name : '') +
        ' \u2014 ' + fmtDate(evt.created_at)
      ));
      expandedEl.appendChild(actRow);
    });
  } else {
    var noAct = document.createElement('div');
    noAct.className = 'lb-activity-row lb-muted';
    noAct.textContent = 'No recent activity';
    expandedEl.appendChild(noAct);
  }

  afterEl.after(expandedEl);
}

// ---- Public API ----
export function initLeaderboard() {
  buildPanel();
}

export function togglePanel() {
  if (!panelEl) return;
  isOpen = !isOpen;
  panelEl.classList.toggle('open', isOpen);
  if (isOpen) refreshList();
  return isOpen;
}

export function closeLeaderboard() {
  if (!panelEl) return;
  isOpen = false;
  panelEl.classList.remove('open');
}

export function isLeaderboardOpen() { return isOpen; }
```

- [ ] **Step 2: Verify no syntax errors**

Open the app, check console for import errors.

- [ ] **Step 3: Commit**

```bash
git add js/leaderboard.js
git commit -m "feat: add leaderboard panel module"
```

---

## Chunk 3: Integration & Styling

### Task 7: Add leaderboard toggle to sidebar

**Files:**
- Modify: `js/providers.js:187-222`

- [ ] **Step 1: Import leaderboard and add sidebar section**

Add import at top of `js/providers.js` (after line 2):

```js
import { togglePanel as toggleLeaderboard, isLeaderboardOpen } from './leaderboard.js';
```

Insert a new leaderboard section after the geolocation snap button (after line 216, before `// Store refs`). Add a divider and the leaderboard toggle:

```js
  // Divider 4
  var divider4 = document.createElement('div');
  divider4.className = 'tile-switcher-divider';
  panel.appendChild(divider4);

  // LEADERBOARD section
  var lbTitle = document.createElement('div');
  lbTitle.className = 'tile-switcher-title';
  lbTitle.textContent = '> LEADERBOARD';
  panel.appendChild(lbTitle);

  var lbRow = document.createElement('div');
  lbRow.className = 'tile-option';
  var lbIndicator = document.createElement('span');
  lbIndicator.className = 'tile-option-indicator';
  lbIndicator.textContent = '[\u25CB]';
  var lbLabel = document.createElement('span');
  lbLabel.className = 'tile-option-label';
  lbLabel.textContent = 'Rankings';
  lbRow.appendChild(lbIndicator);
  lbRow.appendChild(lbLabel);
  panel.appendChild(lbRow);

  lbRow.addEventListener('click', function () {
    var visible = toggleLeaderboard();
    lbRow.classList.toggle('active', visible);
    lbIndicator.textContent = visible ? '[\u25CF]' : '[\u25CB]';
  });
```

- [ ] **Step 2: Verify the toggle appears in sidebar**

Open the app, verify `> LEADERBOARD` section appears in the left sidebar below MY LOCATION.

- [ ] **Step 3: Commit**

```bash
git add js/providers.js
git commit -m "feat: add leaderboard toggle to sidebar"
```

---

### Task 8: Initialize leaderboard in app.js

**Files:**
- Modify: `js/app.js:1-16` (imports) and `js/app.js:259-282` (auth callbacks)

- [ ] **Step 1: Add import**

Add to the imports at the top of `js/app.js` (after line 15):

```js
import { initLeaderboard, closeLeaderboard, isLeaderboardOpen } from './leaderboard.js';
```

- [ ] **Step 2: Call initLeaderboard after initGraph**

Add after the `initGraph(...)` block (after line 71):

```js
initLeaderboard();
```

- [ ] **Step 3: Close leaderboard on signout**

In the `onSignedOut` callback (around line 279), add before `clearCachedProfile()`:

```js
    closeLeaderboard();
```

- [ ] **Step 4: Add Escape key handler for leaderboard**

In the keyboard handler (around line 158), add after the bottom sheet overlay Escape check and before the measure guide check:

```js
  if (e.key === 'Escape' && isLeaderboardOpen()) {
    closeLeaderboard();
    return;
  }
```

- [ ] **Step 5: Verify initialization**

Open the app, authenticate, click Rankings in sidebar. The panel should appear (unstyled until CSS is added).

- [ ] **Step 6: Commit**

```bash
git add js/app.js
git commit -m "feat: initialize leaderboard on app startup"
```

---

### Task 9: Add leaderboard CSS styles

**Files:**
- Modify: `css/app.css` (insert before the `@media (max-width: 767px)` block at line 1373)

- [ ] **Step 1: Add leaderboard panel styles**

Insert the following styles before the `@media (max-width: 767px)` block in `css/app.css`:

```css
/* ---- Leaderboard panel ---- */
.leaderboard-panel {
  position: fixed;
  top: 0;
  right: 0;
  width: 300px;
  height: 100dvh;
  background: var(--surface);
  border-left: 1px solid var(--border);
  z-index: 800;
  display: flex;
  flex-direction: column;
  transform: translateX(100%);
  transition: transform 0.25s ease;
  font-size: 0.7rem;
  overflow: hidden;
}
.leaderboard-panel.open { transform: translateX(0); }

.lb-header {
  display: flex;
  justify-content: space-between;
  align-items: center;
  padding: 14px;
  border-bottom: 1px solid var(--border);
}
.lb-title {
  color: var(--accent);
  font-weight: 700;
  font-size: 0.75rem;
  letter-spacing: 0.1em;
}
.lb-close {
  background: none;
  border: none;
  color: var(--muted);
  font-family: var(--font);
  font-size: 0.7rem;
  cursor: pointer;
}
.lb-close:hover { color: var(--text); }

.lb-filters {
  display: flex;
  gap: 8px;
  padding: 10px 14px;
  border-bottom: 1px solid var(--border);
}
.lb-filter-btn {
  background: none;
  border: 1px solid var(--border);
  color: var(--muted);
  font-family: var(--font);
  font-size: 0.6rem;
  padding: 3px 10px;
  cursor: pointer;
  letter-spacing: 0.05em;
}
.lb-filter-btn.active {
  border-color: var(--accent);
  color: var(--accent);
}
.lb-filter-btn:hover:not(.active) { color: var(--text); border-color: var(--text); }

.lb-list {
  flex: 1;
  overflow-y: auto;
  padding: 6px 0;
}

.lb-entry {
  border: 1px solid var(--border);
  margin: 0 10px 4px;
  padding: 8px 10px;
}
.lb-entry-own {
  border-color: var(--accent);
  background: #0d1a0f;
}
.lb-entry-top {
  display: flex;
  align-items: baseline;
  gap: 4px;
  flex-wrap: wrap;
  margin-bottom: 4px;
}
.lb-rank { color: #ffaa00; font-weight: 700; }
.lb-name { color: var(--text); }
.lb-you-tag { color: var(--accent); font-size: 0.55rem; }
.lb-score { margin-left: auto; color: var(--accent); font-size: 0.6rem; }
.lb-mult { color: var(--accent); font-size: 0.55rem; margin-left: 4px; }

.lb-accuracy-bar {
  height: 4px;
  background: #1a1a1a;
  margin: 4px 0 2px;
}
.lb-accuracy-fill {
  height: 100%;
  background: var(--accent);
  transition: width 0.3s;
}
.lb-accuracy-label {
  font-size: 0.5rem;
  color: var(--muted);
}
.lb-entry-stats {
  font-size: 0.5rem;
  color: var(--muted);
  margin-top: 2px;
}

/* Expanded stats (inline accordion) */
.lb-expanded {
  border: 1px solid var(--accent);
  border-top: 1px dashed var(--accent);
  margin: -4px 10px 4px;
  padding: 10px;
  background: #0d1a0f;
  font-size: 0.6rem;
}
.lb-exp-line {
  line-height: 2;
  color: #ccc;
}
.lb-exp-section {
  color: var(--muted);
  font-size: 0.55rem;
  margin-top: 8px;
  margin-bottom: 4px;
  border-top: 1px solid var(--border);
  padding-top: 6px;
}
.lb-progress-bar {
  height: 6px;
  background: #1a1a1a;
  margin: 4px 0 8px;
}
.lb-progress-fill {
  height: 100%;
  background: var(--accent);
}
.lb-activity-row {
  font-size: 0.55rem;
  line-height: 1.8;
  color: #888;
}
.lb-points-pos { color: var(--accent); }
.lb-points-neg { color: var(--danger); }
.lb-muted { color: var(--muted); }

.lb-empty {
  padding: 20px 14px;
  color: var(--muted);
  text-align: center;
}

/* Edit name section */
.lb-edit-name {
  border-top: 1px solid var(--border);
  padding: 10px 14px;
}
.lb-edit-name-label {
  color: var(--muted);
  font-size: 0.55rem;
  letter-spacing: 0.1em;
  margin-bottom: 6px;
}
.lb-edit-name-row {
  display: flex;
  gap: 6px;
}
.lb-name-input {
  flex: 1;
  background: var(--bg);
  border: 1px solid var(--border);
  color: var(--text);
  font-family: var(--font);
  font-size: 0.6rem;
  padding: 4px 8px;
  text-transform: uppercase;
  letter-spacing: 0.05em;
}
.lb-name-input:not([readonly]) {
  border-color: var(--accent);
}
.lb-name-btn {
  background: transparent;
  border: 1px solid var(--accent);
  color: var(--accent);
  font-family: var(--font);
  font-size: 0.55rem;
  padding: 4px 10px;
  cursor: pointer;
  letter-spacing: 0.05em;
}
.lb-name-btn:hover { background: var(--accent); color: var(--bg); }
.lb-name-error {
  color: var(--danger);
  font-size: 0.5rem;
  margin-top: 4px;
}
```

- [ ] **Step 2: Add mobile styles inside the existing `@media (max-width: 767px)` block**

Add inside the mobile media query:

```css
  /* ---- Leaderboard panel mobile ---- */
  .leaderboard-panel {
    width: 100%;
  }
```

- [ ] **Step 3: Verify styling**

Open the app, authenticate, click Rankings. The panel should slide in from the right with the terminal theme. Entries should show rank, scores, accuracy bars. Click your own entry to expand stats.

- [ ] **Step 4: Commit**

```bash
git add css/app.css
git commit -m "feat: add leaderboard panel CSS styles"
```

---

### Task 10: End-to-end verification

- [ ] **Step 1: Verify scoring triggers**

Create a new pin with frequency + power data. Check Supabase dashboard:

```sql
SELECT * FROM score_events ORDER BY created_at DESC LIMIT 10;
SELECT * FROM user_stats;
```

Expected: `pin_created` (+10), `has_frequency` (+20), `has_power_dbm` (+15) events. `user_stats` reflects correct totals.

- [ ] **Step 2: Verify leaderboard displays data**

Open the app, click Rankings. Your entry should appear with correct score, accuracy bar, and stats.

- [ ] **Step 3: Verify inline expansion**

Click your own entry. Stats should expand showing rank, next rank, progress bar, photos count, and recent activity feed.

- [ ] **Step 4: Verify display name editing**

Click EDIT, change name to a valid value, click SAVE. Name should update in the leaderboard without page refresh.

- [ ] **Step 5: Verify weekly filter**

Switch to WEEKLY tab. Should show scores from the past 7 days only.

- [ ] **Step 6: Final commit**

```bash
git add supabase-leaderboard.sql js/leaderboard.js js/db.js js/providers.js js/app.js css/app.css
git commit -m "feat: complete leaderboard & accuracy system phase 1"
```
