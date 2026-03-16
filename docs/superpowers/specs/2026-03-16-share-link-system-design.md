# Public Share Link System — Design Spec

**Date:** 2026-03-16
**Scope:** Read-only shareable URLs for pins and map areas, no auth required to view

---

## Overview

A read-only share system for sending field reports to stakeholders who have no account. Hash-based URLs route to a standalone `share.html` page that loads pin/area data via Supabase anon key. No edit controls exposed. View counts derived from `share_views` table (not stored on pins directly).

---

## Decisions Made

| Decision | Choice | Rationale |
|---|---|---|
| Architecture | Separate `share.html` | Total isolation from edit controls; zero risk of leaking auth UI |
| URL routing | Hash-based (`/#/share/pin/[id]`) | No server config needed; avoids cache issues; TODO for clean URLs on deploy |
| View logging | `SECURITY DEFINER` RPC callable by anon | Simple, works immediately; text fields truncated; TODO for Edge Function before going public |
| OG meta tags | Static fallback | Dynamic OG requires server-side rendering; TODO for Edge Function OG |
| `share_enabled` toggle UI | Deferred | Column exists in schema but no toggle in edit modal yet; YAGNI |
| View count storage | Derived from `COUNT(*)` on `share_views` | Avoids data integrity issues with direct `view_count` column updates |
| Profile access for anon | Scoped RPC function | Prevents leaking user UUIDs, roles, and admin status to anonymous visitors |
| Supabase config in share.html | Inline constants | No ES module imports; values duplicated from config.js with a comment to keep in sync |
| Bbox parameter order | `south,west,north,east` | Standard bbox convention, documented explicitly |

---

## URL Schemes

```
Pin share:   yourapp.com/#/share/pin/[pin-id]
Area share:  yourapp.com/#/share/area?bbox=south,west,north,east
```

Inbound to main app (from "Open Full Map" button):
```
yourapp.com/?pin=[pin-id]
yourapp.com/?bbox=south,west,north,east
```

---

## Database Schema

### Modified Table: `pins`

```sql
ALTER TABLE pins
  ADD COLUMN share_enabled BOOLEAN DEFAULT true;
```

No `view_count` column — derived from `SELECT COUNT(*) FROM share_views WHERE pin_id = ?`.

### New Table: `share_views`

```sql
CREATE TABLE share_views (
  id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  pin_id     UUID REFERENCES pins(id) ON DELETE CASCADE,
  viewed_at  TIMESTAMPTZ DEFAULT now(),
  referrer   TEXT CHECK (char_length(referrer) <= 2048),
  user_agent TEXT CHECK (char_length(user_agent) <= 1024)
);

CREATE INDEX idx_share_views_pin_id ON share_views(pin_id);
CREATE INDEX idx_pins_share_enabled ON pins(id) WHERE share_enabled = true;
```

### RLS Policies

```sql
-- share_views: no direct anon insert (use RPC instead)
ALTER TABLE share_views ENABLE ROW LEVEL SECURITY;

-- share_views: authenticated users can read views for their own pins
CREATE POLICY "owner_read_share_views" ON share_views
  FOR SELECT TO authenticated
  USING (pin_id IN (SELECT id FROM pins WHERE created_by = auth.uid()));

-- pins: anon can SELECT shared pins (for share page reads)
CREATE POLICY "anon_read_shared_pins" ON pins
  FOR SELECT TO anon
  USING (share_enabled = true);

-- pin_photos: anon can SELECT photos for shared pins
CREATE POLICY "anon_read_shared_pin_photos" ON pin_photos
  FOR SELECT TO anon
  USING (pin_id IN (SELECT id FROM pins WHERE share_enabled = true));

-- pin_comments: anon can SELECT comments for shared pins
CREATE POLICY "anon_read_shared_pin_comments" ON pin_comments
  FOR SELECT TO anon
  USING (pin_id IN (SELECT id FROM pins WHERE share_enabled = true));
```

No anon policy on `profiles` — comment author names fetched via scoped RPC (see below).

### RPC Functions

**Log share view** (callable by anon, truncates text inputs):

```sql
CREATE OR REPLACE FUNCTION log_share_view(target_pin_id UUID, p_referrer TEXT DEFAULT NULL, p_user_agent TEXT DEFAULT NULL)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER SET search_path = public
AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM pins WHERE id = target_pin_id AND share_enabled = true) THEN
    INSERT INTO share_views (pin_id, referrer, user_agent)
    VALUES (target_pin_id, LEFT(p_referrer, 2048), LEFT(p_user_agent, 1024));
  END IF;
END;
$$;
```

**Get comment authors for a shared pin** (returns only display_name, no role or UUID leak):

```sql
CREATE OR REPLACE FUNCTION get_comment_authors(p_pin_id UUID)
RETURNS TABLE(owner_id UUID, display_name TEXT)
LANGUAGE sql
SECURITY DEFINER SET search_path = public
AS $$
  SELECT p.id, p.display_name
  FROM profiles p
  WHERE p.id IN (
    SELECT DISTINCT c.owner_id FROM pin_comments c WHERE c.pin_id = p_pin_id
  )
  AND EXISTS (SELECT 1 FROM pins WHERE id = p_pin_id AND share_enabled = true);
$$;
```

**Get view count for a pin** (callable by authenticated owner):

```sql
CREATE OR REPLACE FUNCTION get_pin_view_count(p_pin_id UUID)
RETURNS INT
LANGUAGE sql
SECURITY DEFINER SET search_path = public
AS $$
  SELECT COUNT(*)::INT FROM share_views WHERE pin_id = p_pin_id;
$$;
```

---

## Share Page (`share.html`)

### Architecture

Standalone HTML file at project root. Loads:
- `css/app.css` (reuses existing theme)
- Leaflet CSS + JS (from CDN, same versions as index.html)
- Supabase JS (from CDN, same version as index.html)
- Inline JS: Supabase config (duplicated from `js/config.js` with sync comment), tower icon function, share page logic

Does NOT load any app JS modules (no `app.js`, `auth.js`, `modal.js`, etc.).

### Static OG Tags

```html
<meta property="og:title" content="5G Tower Map — Field Report">
<meta property="og:description" content="Cell tower survey data — location, signal parameters, and field notes">
<meta property="og:type" content="website">
```

TODO: Dynamic OG via Edge Function when deployed.

### Clipboard Fallback

`navigator.clipboard.writeText()` requires HTTPS. For local dev over HTTP, fall back to `document.execCommand('copy')` with a temporary textarea element.

### Hash Route Detection

On page load, parse `window.location.hash`:
- `#/share/pin/[uuid]` → pin share mode
- `#/share/area?bbox=south,west,north,east` → area share mode
- Anything else → show error

### Pin Share Mode

1. Extract pin ID from hash
2. Call `log_share_view` RPC with pin ID, `document.referrer`, `navigator.userAgent`
3. Fetch pin: `supabase.from('pins').select('*, pin_photos(id, storage_path), pin_comments(body, created_at, owner_id)').eq('id', pinId).single()`
   - Note: RLS policy `anon_read_shared_pins` implicitly filters `share_enabled = true` — no explicit filter needed in query
4. Fetch comment author display names via `get_comment_authors` RPC
5. If error or `!pin` → render error: "PIN NOT FOUND OR NO LONGER AVAILABLE"
6. Render map centered on pin at zoom 16 with SVG tower marker
7. Render read-only data panel (see layout below)

### Area Share Mode

1. Extract bbox from hash query string (order: south, west, north, east)
2. Fetch pins within bounds: `supabase.from('pins').select('*').gte('lat', south).lte('lat', north).gte('lng', west).lte('lng', east)`
3. Render map fitted to bounds
4. Add all pins as markers with read-only popups (condensed: name, status, frequency, cell type)
5. No view count logging for area shares

### Read-Only Pin Panel Layout

```
┌──────────────────────────────────────────┐
│  > 5G TOWER MAP // FIELD REPORT          │
├──────────────────────────────────────────┤
│  > TOWER_ID : {pin.name}                 │
│                                          │
│  LAT        : {pin.lat}                  │
│  LNG        : {pin.lng}                  │
│  STATUS     : [{pin.status}]             │
│  VERIFIED   : [YES] or [NO]             │
│  LOGGED     : {pin.created_at}           │
│  FREQUENCY  : {pin.frequency_ghz} GHz    │
│  CELL TYPE  : {pin.cell_type}            │
│  DATA QUAL  : [--------__] {label}       │
├──────────────────────────────────────────┤
│  [ photo carousel — read only ]          │
├──────────────────────────────────────────┤
│  > FIELD NOTES                           │
│  {comments listed, no input box}         │
├──────────────────────────────────────────┤
│  [ > OPEN FULL MAP ]  [ > COPY LINK ]    │
└──────────────────────────────────────────┘
```

### Footer Buttons

- `[ OPEN FULL MAP ]` → navigates to `index.html?pin={pinId}`
- `[ COPY LINK ]` → copies current URL to clipboard, shows toast "LINK COPIED"

---

## Main App Changes

### Share Button in Pin Popup

Add `[ SHARE ]` button to the popup footer in `js/map.js`. Visible to all authenticated users. Copies `window.location.origin + '/#/share/pin/' + pin.id` to clipboard and shows toast.

### Inbound Parameter Handling

New function `handleInboundParams()` called after auth + pin load in `js/app.js`:

1. Read `URLSearchParams` from `window.location.search`
2. If `?pin=[id]`: find pin in cache, `flyTo` + `openPopup` after delay
3. If `?bbox=s,w,n,e`: `fitBounds` to the coordinates
4. Clean params from URL via `history.replaceState`

### Area Share Button

Add `[ SHARE AREA ]` button to the tile-switcher sidebar in `js/providers.js`. Copies `window.location.origin + '/#/share/area?bbox=' + currentBounds` to clipboard.

### View Count in Popup

Show `VIEWS: {count}` row in pin popup, visible only to pin owner (`pin.created_by === getCurrentUserId()`). Fetched via `get_pin_view_count` RPC on popup open.

---

## File Changes Summary

| File | Action | Responsibility |
|---|---|---|
| `supabase-share.sql` | CREATE | Schema changes, RLS, RPC functions |
| `share.html` | CREATE | Standalone share page (HTML + inline JS + inline Supabase config) |
| `js/map.js` | MODIFY | Add SHARE button to popup, add view count row for owner |
| `js/db.js` | MODIFY | Add `share_enabled` to `rowToPin`, add `getViewCount` RPC wrapper |
| `js/app.js` | MODIFY | Add `handleInboundParams()` on auth load |
| `js/providers.js` | MODIFY | Add SHARE AREA button to sidebar |
| `css/app.css` | MODIFY | Share page panel styles (minimal additions) |

---

## TODOs for Deployment

- Clean URL routing (`/share/pin/[id]` instead of hash) via hosting rewrite rules
- Edge Function for view logging (replace anon-callable RPC)
- Dynamic OG meta tags via Edge Function (per-pin title, description, photo)
- `share_enabled` toggle UI in pin edit modal
- HTTPS requirement for clipboard API (document.execCommand fallback works for local dev)
