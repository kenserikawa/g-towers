# Contributor Leaderboard & Accuracy System — Phase 1 Design

**Date:** 2026-03-15
**Scope:** Phase 1 — DB schema, scoring triggers, leaderboard panel, personal stats

---

## Overview

A gamified contribution system that ranks users by quality and quantity of their pins. Accuracy is weighted above volume. The system computes scores via Postgres triggers (never client-side), stores an append-only audit log, and surfaces rankings in a slide-in right panel.

**Phase 1 delivers:** Database schema, scoring triggers, retroactive migration, leaderboard panel UI, inline personal stats, editable display names.

**Deferred to Phase 2:** Anti-abuse rules (duplicate penalty, photo spam cap, comment velocity, score decay), community scoring (comments, upvotes, dispute flag points), location-based filtering (city/region/country adapter).

---

## Decisions Made

| Decision | Choice | Rationale |
|---|---|---|
| Scoring engine | Postgres triggers (`SECURITY DEFINER`) | Atomic, authoritative — score events can't be missed; bypasses RLS safely |
| Ranks | Cosmetic only | No permission gates — all authenticated users keep current capabilities |
| Filters | ALL TIME + WEEKLY | Location filter deferred; adapter interface designed now, implemented in phase 2 |
| Retroactive scoring | Partial | Score existing pins for creation + data quality bonuses; skip historical dispute/verification events |
| Panel layout | Slide-in right panel | Map stays visible, consistent with sidebar pattern |
| Personal stats | Inline accordion expansion | Expands below your leaderboard entry, no navigation |
| Display name editor | Bottom of leaderboard panel | Persistent `> EDIT NAME` section, always visible |
| Display names | Unique, 3-20 chars, uppercase, alphanumeric + underscores | Enforced at DB level with UNIQUE constraint |
| Dispute resolution scoring | Always +30 to pin owner | Phase 1 simplification — no uphold/dismiss distinction yet |
| Dispute penalty | -20 to pin owner | Incentivizes data quality; net +10 after resolution rewards correct data |
| Photo scoring | Points go to photo uploader (`pin_photos.created_by`) | The contributor who adds evidence gets the credit |
| Leaderboard queries | Wrapped in `SECURITY DEFINER` RPC functions | Bypasses `score_events` RLS safely for cross-user aggregation |

---

## Database Schema

### New Table: `user_stats`

Aggregate scores per user, updated by triggers. Never computed on the fly.

```sql
CREATE TABLE user_stats (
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
```

### New Table: `score_events`

Append-only audit trail. Never deleted.

```sql
CREATE TABLE score_events (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id     UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  event_type  TEXT NOT NULL,
  points      INT NOT NULL,
  pin_id      UUID REFERENCES pins(id) ON DELETE SET NULL,
  metadata    JSONB,
  created_at  TIMESTAMPTZ DEFAULT now()
);

CREATE INDEX idx_score_events_user ON score_events(user_id);
CREATE INDEX idx_score_events_weekly ON score_events(created_at, user_id);
```

### Modified Table: `profiles`

Sanitize existing display names, then add UNIQUE constraint and format validation. Update signup trigger to generate compliant names.

```sql
-- Step 1: Sanitize existing display names to comply with new constraint
UPDATE profiles
SET display_name = UPPER(
  REGEXP_REPLACE(
    REGEXP_REPLACE(SPLIT_PART(display_name, '@', 1), '[^a-zA-Z0-9_]', '_', 'g'),
    '_{2,}', '_', 'g'
  )
);

-- Step 2: Ensure minimum length (pad short names)
UPDATE profiles
SET display_name = display_name || '_' || SUBSTR(id::text, 1, 4)
WHERE LENGTH(display_name) < 3;

-- Step 3: Deduplicate (append numeric suffix for collisions)
-- Handled by a DO block that iterates duplicates and appends _N

-- Step 4: Add constraints
ALTER TABLE profiles
  ADD CONSTRAINT profiles_display_name_unique UNIQUE (display_name),
  ADD CONSTRAINT profiles_display_name_format
    CHECK (display_name ~ '^[A-Z0-9_]{3,20}$');

-- Step 5: Update signup trigger to generate compliant names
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
```

### RLS Policies

```sql
-- user_stats: anyone authenticated can read, no direct writes (triggers are SECURITY DEFINER)
ALTER TABLE user_stats ENABLE ROW LEVEL SECURITY;
CREATE POLICY "user_stats_read" ON user_stats FOR SELECT TO authenticated USING (true);

-- score_events: users can read their own events (leaderboard queries use SECURITY DEFINER RPCs)
ALTER TABLE score_events ENABLE ROW LEVEL SECURITY;
CREATE POLICY "score_events_read_own" ON score_events FOR SELECT TO authenticated
  USING (user_id = auth.uid());

-- pins: allow non-owners to update verify/dispute fields
-- (supplements existing "Owner update pins" policy)
CREATE POLICY "Authenticated verify and dispute pins" ON pins
  FOR UPDATE TO authenticated
  USING (auth.uid() IS NOT NULL)
  WITH CHECK (
    -- Only allow changes to verification and dispute fields
    -- (enforced by the app layer — RLS permits the UPDATE, app restricts which columns)
    auth.uid() IS NOT NULL
  );
```

**Note on pins RLS:** The existing `"Owner update pins"` policy restricts updates to `created_by = auth.uid()`. This blocks non-owner verification and dispute actions. The new policy allows any authenticated user to update pins, with the application layer controlling which fields are modified. This matches the existing `verifyPin()` and `flagDispute()` intent in `db.js`.

---

## Scoring Model

### Point Values

| Event | Points | Trigger | Recipient |
|---|---|---|---|
| `pin_created` | +10 | `pins` INSERT | Pin creator |
| `has_frequency` | +20 | `pins` INSERT/UPDATE (NULL → non-NULL) | Pin creator |
| `has_power_dbm` | +15 | `pins` INSERT/UPDATE (NULL → non-NULL) | Pin creator |
| `has_cell_id` | +20 | `pins` INSERT/UPDATE (NULL → non-NULL) | Pin creator |
| `has_measurement_device` | +10 | `pins` INSERT/UPDATE (NULL → non-NULL) | Pin creator |
| `has_radius` | +10 | `pins` INSERT/UPDATE (NULL → non-NULL) | Pin creator |
| `has_photo` | +15 | `pin_photos` INSERT (max 3 scored per pin) | Photo uploader |
| `scan_confirmed` | +15 | `pins` INSERT where `detection_source = 'opencellid_scan'` | Pin creator |
| `pin_verified` | +50 | `pins` UPDATE (`verified` false→true) | Pin creator |
| `pin_disputed` | -20 | `pins` UPDATE (`dispute_flag` false→true) | Pin creator |
| `dispute_resolved` | +30 | `pins` UPDATE (`dispute_flag` true→false) | Pin creator |

### Accuracy Multiplier

Recalculated on every `user_stats` change:

```
IF total_pins = 0 THEN multiplier = 1.0, rank = 'OBSERVER', RETURN

verifiedRate = verified_pins / total_pins
disputeRate  = disputed_pins / total_pins
accuracy     = verifiedRate - (disputeRate * 1.5)

accuracy >= 0.8  → 1.5  (ELITE)
accuracy >= 0.6  → 1.25 (TRUSTED)
accuracy >= 0.4  → 1.0  (STANDARD)
accuracy >= 0.2  → 0.85 (FLAGGED)
otherwise        → 0.7  (UNRELIABLE)
```

The multiplier is applied when displaying the final score: `displayed_score = total_score * accuracy_multiplier`.

### Rank Thresholds

Applied to `total_score * accuracy_multiplier`:

| Rank | Label | Min Score |
|---|---|---|
| 0 | OBSERVER | 0 |
| 1 | FIELD TECH | 100 |
| 2 | SURVEYOR | 500 |
| 3 | ANALYST | 1500 |
| 4 | TRUSTED AGENT | 5000 |
| 5 | ELITE MAPPER | 15000 |

---

## Trigger Functions

All trigger functions are declared `SECURITY DEFINER SET search_path = public` to bypass RLS when writing to `user_stats` and `score_events`. This follows the existing pattern used by `create_profile_on_signup`.

### `on_pin_insert()` — `AFTER INSERT ON pins`

1. Ensure `user_stats` row exists for `NEW.created_by` (upsert)
2. Award `pin_created` (+10)
3. If `detection_source = 'opencellid_scan'`, award `scan_confirmed` (+15)
4. Check each data field on NEW; award bonus for each non-NULL field
5. Increment `total_pins` on `user_stats`
6. Store `{"lat": NEW.lat, "lng": NEW.lng}` in `score_events.metadata`
7. Set `updated_at = now()` on `user_stats`
8. Call `recalc_rank(NEW.created_by)`

### `on_pin_update()` — `AFTER UPDATE ON pins`

1. For each scored field: if OLD was NULL and NEW is non-NULL, award bonus (prevents re-scoring on edits)
2. If `verified` changed false→true: award `pin_verified` (+50) to pin creator, increment `verified_pins`
3. If `dispute_flag` changed false→true: award `pin_disputed` (-20) to pin creator, increment `disputed_pins`
4. If `dispute_flag` changed true→false: award `dispute_resolved` (+30) to pin creator, decrement `disputed_pins`
5. Set `updated_at = now()` on `user_stats`
6. Call `recalc_rank(NEW.created_by)`

### `on_photo_insert()` — `AFTER INSERT ON pin_photos`

1. Count existing photos for that pin (including the new one)
2. If count <= 3: award `has_photo` (+15) to `NEW.created_by` (the photo uploader), increment `total_photos`
3. If count > 3: no points (cap enforced at 3 scored photos per pin)
4. Set `updated_at = now()` on `user_stats`
5. Call `recalc_rank(NEW.created_by)`

**Note:** A minor race condition exists if two photos are inserted simultaneously for the same pin — both triggers could see count <= 3. Accepted for Phase 1; Phase 2 anti-abuse can add advisory locks if needed.

### `recalc_rank(p_user_id UUID)` — helper function

1. Read `user_stats` for user
2. Guard: if `total_pins = 0`, set `accuracy_multiplier = 1.0`, `rank_label = 'OBSERVER'`, return
3. Compute `accuracy_multiplier` from formula
4. Compute `effective_score = total_score * accuracy_multiplier`
5. Determine `rank_label` from thresholds
6. Update `user_stats` with new multiplier, rank, and `updated_at = now()`

---

## Retroactive Migration

A one-time SQL script wrapped in a single transaction (`BEGIN` / `COMMIT`):

1. For each user with pins:
   - Create `user_stats` row
   - For each pin: insert `score_events` for `pin_created` and each non-NULL data field
   - Count photos per pin (capped at 3), insert `has_photo` events
   - Sum all points into `total_score`
   - Set `total_pins`, `total_photos` counts
2. Run `recalc_rank()` for each user
3. All retroactive events include `{"retroactive": true}` in metadata

---

## Leaderboard RPC Functions

Both leaderboard queries are wrapped in `SECURITY DEFINER` RPC functions to bypass `score_events` RLS for cross-user aggregation.

### `get_leaderboard_all_time(p_limit INT DEFAULT 50)`

```sql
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
```

### `get_leaderboard_weekly(p_limit INT DEFAULT 50)`

```sql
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
```

### `get_my_recent_activity(p_limit INT DEFAULT 10)`

```sql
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

---

## Location Filter Adapter (Interface Only)

Designed now, implemented in phase 2. The `score_events.metadata` JSONB field stores `{"lat": ..., "lng": ...}` for pin-related events. Future location filtering queries this field with PostGIS or bounding-box checks.

The leaderboard RPC functions accept an optional `location_filter` parameter in phase 2:

```sql
-- Phase 1: no location parameter
-- Phase 2: add p_location JSONB DEFAULT NULL
--   {"type": "viewport", "bounds": {"south": ..., "north": ..., "west": ..., "east": ...}}
--   {"type": "city", "name": "Madrid", "bounds": {...}}
--   {"type": "country", "code": "ES"}
```

The UI reserves space for a third filter button (grayed out / disabled) next to ALL TIME and WEEKLY.

---

## UI Architecture

### New Module: `js/leaderboard.js`

Responsible for:
- Fetching leaderboard data via Supabase RPC calls
- Building the right-side panel DOM
- Handling filter switches (ALL TIME / WEEKLY)
- Inline expansion of own stats
- Display name editing with client-side validation (`^[A-Z0-9_]{3,20}$`)
- Toggle open/close

### Panel Structure

```
┌─────────────────────────────────┐
│ > LEADERBOARD            [ × ] │  ← header + close
├─────────────────────────────────┤
│ [● ALL TIME] [○ WEEKLY]        │  ← time filters
├─────────────────────────────────┤
│ #01  NAME          PTS    M×   │  ← rank entry
│ ████████████████░░  94% ACC    │     accuracy bar
│ N PINS | N VERIFIED | N DISP   │     stats line
├─────────────────────────────────┤
│ #02  YOU ▼         PTS    M×   │  ← own entry (highlighted)
│ ████████████░░░░░░  81% ACC    │
│ N PINS | N VERIFIED | N DISP   │
│┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄│
│ RANK    : [SURVEYOR]           │  ← expanded stats
│ NEXT    : ANALYST @ 1,500      │     (correct threshold)
│ ████████████████████░░  96%    │     rank progress
│ PHOTOS  : 89 uploaded          │
│ > RECENT                       │
│ +50 VERIFIED — Torre Sol 03-15 │     activity feed
│ +15 PHOTO — Gran Vía 03-14    │
│ -20 DISPUTED — Alcalá 03-13   │
├─────────────────────────────────┤
│ #03  NAME          PTS    M×   │
│ ...                             │
├─────────────────────────────────┤
│ > DISPLAY NAME                 │  ← always visible
│ [SURVEYOR_KEN     ] [EDIT]     │
└─────────────────────────────────┘
```

### Entry Point

New section in the tile-switcher sidebar (providers.js):

```
> LEADERBOARD
[○] Rankings
```

Clicking toggles the right-side panel open/closed.

### Styling

All styles in `css/app.css`, following existing patterns:
- `.leaderboard-panel` — right-side fixed panel
- `.lb-entry` — rank row
- `.lb-entry-own` — highlighted own entry (green border + background)
- `.lb-expanded` — inline stats expansion
- `.lb-filter-btn` / `.lb-filter-btn.active` — time filter tabs
- `.lb-accuracy-bar` — progress bar for accuracy percentage
- `.lb-activity-row` — recent activity line
- `.lb-edit-name` — bottom name editor section

Mobile: panel slides in from right as overlay with backdrop, same pattern as the existing sidebar.

### Display Name Validation (Client-Side)

Before sending to server, validate:
- Length: 3-20 characters
- Characters: A-Z, 0-9, underscore only
- Auto-uppercase input
- Show inline error message on invalid input
- On success, update the display in the leaderboard without full reload

---

## File Changes Summary

| File | Change |
|---|---|
| `supabase-leaderboard.sql` | NEW — schema, triggers, RLS, RPC functions, retroactive migration |
| `js/leaderboard.js` | NEW — panel UI, data fetching, filters, name editing |
| `js/providers.js` | MODIFY — add leaderboard toggle to sidebar |
| `js/app.js` | MODIFY — initialize leaderboard module |
| `css/app.css` | MODIFY — add leaderboard panel styles |
| `js/db.js` | MODIFY — add display name update function |

---

## Out of Scope (Phase 2)

- Anti-abuse: duplicate pin penalty, photo spam cap, comment velocity limit, score decay
- Community scoring: comment points, upvote points, dispute flag submission points
- Location filtering: city/region/country/continent adapter implementation
- Admin rank (manual assignment)
- Rank badges in comment threads and pin popup attribution
- Realtime subscription for live leaderboard updates
