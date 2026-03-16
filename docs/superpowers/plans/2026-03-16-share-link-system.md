# Share Link System Implementation Plan

> **For agentic workers:** REQUIRED: Use superpowers:subagent-driven-development (if subagents available) or superpowers:executing-plans to implement this plan. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add read-only shareable URLs for individual pins and map areas, accessible without authentication.

**Architecture:** Standalone `share.html` page loads Leaflet + Supabase client (no app modules). Hash-based routing (`/#/share/pin/[id]`). Anon Supabase reads via RLS policies. View logging via SECURITY DEFINER RPC. Main app gets SHARE buttons + inbound param handling.

**Tech Stack:** Supabase (RLS, RPC), Leaflet, vanilla JS, HTML

**Spec:** `docs/superpowers/specs/2026-03-16-share-link-system-design.md`

---

## File Map

| File | Action | Responsibility |
|---|---|---|
| `supabase-share.sql` | CREATE | Schema, RLS policies, RPC functions |
| `share.html` | CREATE | Standalone share page shell (loads js/share.js) |
| `js/share.js` | CREATE | Share page logic (non-module, loaded by share.html) |
| `js/map.js` | MODIFY | Add SHARE button to popup, view count for owner |
| `js/db.js` | MODIFY | Add `share_enabled` to `rowToPin`, add `getViewCount` wrapper |
| `js/app.js` | MODIFY | Add `handleInboundParams()` after auth |
| `js/providers.js` | MODIFY | Add SHARE AREA button to sidebar |

---

## Chunk 1: Database

### Task 1: Create supabase-share.sql

**Files:**
- Create: `supabase-share.sql`

- [ ] **Step 1: Write the complete SQL migration**

Create `supabase-share.sql`:

```sql
-- =============================================================
-- SHARE LINK SYSTEM
-- Run in Supabase SQL Editor
-- =============================================================

BEGIN;

-- ---- Schema changes ----
ALTER TABLE pins ADD COLUMN IF NOT EXISTS share_enabled BOOLEAN DEFAULT true;

CREATE TABLE IF NOT EXISTS share_views (
  id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  pin_id     UUID REFERENCES pins(id) ON DELETE CASCADE,
  viewed_at  TIMESTAMPTZ DEFAULT now(),
  referrer   TEXT CHECK (char_length(referrer) <= 2048),
  user_agent TEXT CHECK (char_length(user_agent) <= 1024)
);

CREATE INDEX IF NOT EXISTS idx_share_views_pin_id ON share_views(pin_id);
CREATE INDEX IF NOT EXISTS idx_pins_share_enabled ON pins(id) WHERE share_enabled = true;

-- ---- RLS ----
ALTER TABLE share_views ENABLE ROW LEVEL SECURITY;

CREATE POLICY "owner_read_share_views" ON share_views
  FOR SELECT TO authenticated
  USING (pin_id IN (SELECT id FROM pins WHERE created_by = auth.uid()));

-- Anon read policies for share page
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename = 'pins' AND policyname = 'anon_read_shared_pins') THEN
    CREATE POLICY "anon_read_shared_pins" ON pins
      FOR SELECT TO anon USING (share_enabled = true);
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename = 'pin_photos' AND policyname = 'anon_read_shared_pin_photos') THEN
    CREATE POLICY "anon_read_shared_pin_photos" ON pin_photos
      FOR SELECT TO anon
      USING (pin_id IN (SELECT id FROM pins WHERE share_enabled = true));
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename = 'pin_comments' AND policyname = 'anon_read_shared_pin_comments') THEN
    CREATE POLICY "anon_read_shared_pin_comments" ON pin_comments
      FOR SELECT TO anon
      USING (pin_id IN (SELECT id FROM pins WHERE share_enabled = true));
  END IF;
END $$;

-- ---- RPC: Log share view (callable by anon) ----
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

-- ---- RPC: Get comment authors for shared pin (no profile leak) ----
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

-- ---- RPC: Get view count (authenticated owner only) ----
CREATE OR REPLACE FUNCTION get_pin_view_count(p_pin_id UUID)
RETURNS INT
LANGUAGE plpgsql
SECURITY DEFINER SET search_path = public
AS $$
BEGIN
  -- Only return count if caller owns the pin
  IF NOT EXISTS (SELECT 1 FROM pins WHERE id = p_pin_id AND created_by = auth.uid()) THEN
    RETURN 0;
  END IF;
  RETURN (SELECT COUNT(*)::INT FROM share_views WHERE pin_id = p_pin_id);
END;
$$;

COMMIT;
```

- [ ] **Step 2: Apply in Supabase SQL Editor**

Run the SQL. Verify no errors.

- [ ] **Step 3: Commit**

```bash
git add supabase-share.sql
git commit -m "feat(db): add share link schema, RLS, and RPC functions"
```

---

## Chunk 2: Share Page

### Task 2: Create share.html

**Files:**
- Create: `share.html`

- [ ] **Step 1: Write the complete share.html**

Create `share.html` at the project root. This is a self-contained file with inline JS — no ES module imports. It reuses `css/app.css` for styling and loads Leaflet + Supabase from the same CDN versions as `index.html`.

```html
<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0, user-scalable=no">
<title>5G TOWER MAP // FIELD REPORT</title>

<!-- Open Graph — static fallback -->
<!-- TODO: Dynamic OG via Edge Function when deployed -->
<meta property="og:title" content="5G Tower Map — Field Report">
<meta property="og:description" content="Cell tower survey data — location, signal parameters, and field notes">
<meta property="og:type" content="website">

<meta http-equiv="Content-Security-Policy"
  content="default-src 'self';
    script-src 'self' 'unsafe-eval' https://cdn.jsdelivr.net;
    style-src 'self' 'unsafe-inline' https://cdn.jsdelivr.net https://fonts.googleapis.com;
    img-src 'self' data: blob: https://*.tile.openstreetmap.org https://*.basemaps.cartocdn.com https://*.supabase.co;
    connect-src 'self' https://*.supabase.co;
    font-src 'self' https://fonts.gstatic.com;">

<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=JetBrains+Mono:wght@400;700&display=swap" rel="stylesheet">
<link rel="stylesheet" href="https://cdn.jsdelivr.net/npm/leaflet@1.9.4/dist/leaflet.css" />
<link rel="stylesheet" href="css/app.css" />

<style>
  /* Share page specific layout */
  .share-container {
    display: flex;
    height: 100dvh;
    width: 100vw;
    overflow: hidden;
  }
  .share-map {
    flex: 1;
    min-width: 0;
  }
  .share-panel {
    width: 340px;
    background: var(--surface);
    border-left: 1px solid var(--border);
    overflow-y: auto;
    padding: 16px;
    font-size: 0.7rem;
    display: flex;
    flex-direction: column;
  }
  .share-header {
    color: var(--accent);
    font-weight: 700;
    font-size: 0.8rem;
    letter-spacing: 0.1em;
    padding-bottom: 12px;
    border-bottom: 1px solid var(--border);
    margin-bottom: 12px;
  }
  .share-grid {
    display: grid;
    grid-template-columns: auto 1fr;
    gap: 2px 8px;
    margin-bottom: 12px;
  }
  .share-label {
    color: var(--muted);
    text-transform: uppercase;
    letter-spacing: 0.08em;
    white-space: nowrap;
  }
  .share-value {
    color: var(--text);
  }
  .share-badge {
    display: inline-block;
    padding: 2px 8px;
    font-size: 0.6rem;
    font-weight: 700;
    letter-spacing: 0.1em;
    border: 1px solid;
  }
  .share-badge-active { color: #00ff88; border-color: #00ff88; }
  .share-badge-damaged { color: #ff3c3c; border-color: #ff3c3c; }
  .share-badge-maintenance { color: #ffaa00; border-color: #ffaa00; }
  .share-badge-unknown { color: #555; border-color: #555; }
  .share-badge-verified { color: #00ff88; border-color: #00ff88; }
  .share-badge-unverified { color: #555; border-color: #555; }
  .share-photos {
    margin: 12px 0;
    border-top: 1px solid var(--border);
    padding-top: 12px;
  }
  .share-photos img {
    width: 100%;
    max-height: 200px;
    object-fit: cover;
    margin-bottom: 6px;
    cursor: default;
  }
  .share-comments {
    border-top: 1px solid var(--border);
    padding-top: 12px;
    margin-top: 8px;
  }
  .share-comments-title {
    color: var(--muted);
    font-size: 0.65rem;
    letter-spacing: 0.1em;
    margin-bottom: 8px;
  }
  .share-comment {
    margin-bottom: 8px;
    line-height: 1.6;
  }
  .share-comment-author {
    color: var(--accent);
    font-size: 0.6rem;
  }
  .share-comment-date {
    color: var(--muted);
    font-size: 0.55rem;
    margin-left: 6px;
  }
  .share-comment-body {
    color: var(--text);
    font-size: 0.65rem;
  }
  .share-footer {
    margin-top: auto;
    padding-top: 12px;
    border-top: 1px solid var(--border);
    display: flex;
    gap: 8px;
  }
  .share-btn {
    flex: 1;
    padding: 8px 12px;
    background: transparent;
    border: 1px solid var(--border);
    color: var(--muted);
    font-family: var(--font);
    font-size: 0.65rem;
    font-weight: 700;
    letter-spacing: 0.08em;
    cursor: pointer;
    text-align: center;
    text-transform: uppercase;
  }
  .share-btn:hover { border-color: var(--accent); color: var(--accent); }
  .share-error {
    display: flex;
    align-items: center;
    justify-content: center;
    height: 100dvh;
    color: var(--muted);
    font-family: var(--font);
    font-size: 0.8rem;
    letter-spacing: 0.1em;
    text-align: center;
    padding: 20px;
  }
  .share-toast {
    position: fixed;
    bottom: 60px;
    left: 50%;
    transform: translateX(-50%);
    background: var(--bg);
    color: var(--accent);
    border: 1px solid var(--accent);
    font-family: var(--font);
    font-size: 0.75rem;
    padding: 8px 16px;
    z-index: 9999;
    pointer-events: none;
  }
  /* Quality bar */
  .share-quality-bar {
    display: inline-flex;
    gap: 0;
    margin-left: 4px;
  }
  .share-quality-bar span {
    display: inline-block;
    width: 6px;
    height: 10px;
    background: var(--border);
  }
  .share-quality-bar span.filled {
    background: var(--accent);
  }
  /* Mobile: panel below map */
  @media (max-width: 767px) {
    .share-container { flex-direction: column; }
    .share-map { height: 40vh; }
    .share-panel { width: 100%; height: 60vh; }
  }
</style>
</head>
<body>

<div id="shareApp"></div>

<script src="https://cdn.jsdelivr.net/npm/leaflet@1.9.4/dist/leaflet.min.js"></script>
<script src="https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/dist/umd/supabase.min.js"></script>
<script src="js/share.js"></script>
</body>
</html>
```

Create `js/share.js` with the following content (extracted from inline to avoid `'unsafe-inline'` CSP):

```js
// --- Config (keep in sync with js/config.js) ---
var SUPABASE_URL = 'https://vjcfqpjrxiupydlullil.supabase.co';
var SUPABASE_ANON_KEY = 'sb_publishable_psSnwOOtaUcT6iWmnLIH4g_s723zfwq';

var sb = supabase.createClient(SUPABASE_URL, SUPABASE_ANON_KEY);
var map = null;

// --- Tower icon (duplicated from map.js — share page is standalone) ---
function createTowerIcon(pin) {
  var statusMap = {
    'Active': '#00ff88',
    'Damaged': '#ff3c3c',
    'Under Maintenance': '#ffaa00',
    'Unknown': '#444444',
  };
  var color = (pin && statusMap[pin.status]) || '#444444';
  var opacity = (pin && pin.verified) ? '1' : '0.75';
  var arcOpacity = (pin && pin.dispute_flag) ? '0.3' : '0.6';
  var svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 40 44" width="32" height="36" opacity="' + opacity + '">'
    + '<path d="M14 10 Q8 14 8 20" fill="none" stroke="' + color + '" stroke-width="1.8" stroke-linecap="square"/>'
    + '<path d="M12 7  Q4 12 4 20" fill="none" stroke="' + color + '" stroke-width="1.4" stroke-linecap="square" opacity="' + arcOpacity + '"/>'
    + '<path d="M26 10 Q32 14 32 20" fill="none" stroke="' + color + '" stroke-width="1.8" stroke-linecap="square"/>'
    + '<path d="M28 7  Q36 12 36 20" fill="none" stroke="' + color + '" stroke-width="1.4" stroke-linecap="square" opacity="' + arcOpacity + '"/>'
    + '<line x1="20" y1="0" x2="20" y2="8" stroke="' + color + '" stroke-width="2"/>'
    + '<rect x="18" y="7" width="4" height="4" fill="' + color + '"/>'
    + '<line x1="10" y1="14" x2="30" y2="14" stroke="' + color + '" stroke-width="1.5"/>'
    + '<line x1="20" y1="8" x2="6" y2="44" stroke="' + color + '" stroke-width="1.5"/>'
    + '<line x1="20" y1="8" x2="34" y2="44" stroke="' + color + '" stroke-width="1.5"/>'
    + '<line x1="10" y1="14" x2="28" y2="24" stroke="' + color + '" stroke-width="0.8"/>'
    + '<line x1="30" y1="14" x2="12" y2="24" stroke="' + color + '" stroke-width="0.8"/>'
    + '<line x1="12" y1="24" x2="31" y2="34" stroke="' + color + '" stroke-width="0.8"/>'
    + '<line x1="28" y1="24" x2="9" y2="34" stroke="' + color + '" stroke-width="0.8"/>'
    + '<line x1="12" y1="24" x2="28" y2="24" stroke="' + color + '" stroke-width="1.2"/>'
    + '<line x1="9" y1="34" x2="31" y2="34" stroke="' + color + '" stroke-width="1.2"/>'
    + '<line x1="6" y1="44" x2="34" y2="44" stroke="' + color + '" stroke-width="1.5"/>'
    + '</svg>';
  return L.divIcon({ className: '', html: svg, iconSize: [32, 36], iconAnchor: [16, 36], popupAnchor: [0, -38] });
}

// --- Photo URL helper ---
function photoUrl(storagePath) {
  return sb.storage.from('pin-photos').getPublicUrl(storagePath).data.publicUrl;
}

// --- Clipboard with fallback ---
function copyToClipboard(text) {
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(text).then(function () {
      showShareToast('LINK COPIED TO CLIPBOARD');
    }).catch(function () {
      fallbackCopy(text);
    });
  } else {
    fallbackCopy(text);
  }
}

function fallbackCopy(text) {
  var ta = document.createElement('textarea');
  ta.value = text;
  ta.style.cssText = 'position:fixed;left:-9999px';
  document.body.appendChild(ta);
  ta.select();
  document.execCommand('copy');
  ta.remove();
  showShareToast('LINK COPIED TO CLIPBOARD');
}

function showShareToast(msg) {
  var t = document.createElement('div');
  t.className = 'share-toast';
  t.textContent = '> ' + msg;
  document.body.appendChild(t);
  setTimeout(function () { t.remove(); }, 2500);
}

// --- Data quality label ---
function qualityLabel(score) {
  if (score >= 86) return { label: 'VERIFIED DATA', color: '#00ff88' };
  if (score >= 61) return { label: 'GOOD', color: '#00cc66' };
  if (score >= 31) return { label: 'PARTIAL DATA', color: '#ffaa00' };
  return { label: 'VISUAL ONLY', color: '#555555' };
}

// --- Render error ---
function renderError(msg) {
  document.getElementById('shareApp').textContent = '';
  var el = document.createElement('div');
  el.className = 'share-error';
  el.textContent = '> ' + msg;
  document.getElementById('shareApp').appendChild(el);
}

// --- Init map ---
function initShareMap(containerId) {
  map = L.map(containerId, { zoomControl: true, maxZoom: 20 });
  L.tileLayer('https://{s}.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}{r}.png', {
    attribution: '&copy; OSM &copy; CARTO',
    maxZoom: 20,
  }).addTo(map);
  return map;
}

// --- Build pin data panel ---
function buildPinPanel(pin, comments, authors) {
  var panel = document.createElement('div');
  panel.className = 'share-panel';

  // Header
  var header = document.createElement('div');
  header.className = 'share-header';
  header.textContent = '> 5G TOWER MAP // FIELD REPORT';
  panel.appendChild(header);

  // Data grid
  var grid = document.createElement('div');
  grid.className = 'share-grid';

  function addRow(label, value) {
    var lbl = document.createElement('span');
    lbl.className = 'share-label';
    lbl.textContent = label;
    grid.appendChild(lbl);
    var val = document.createElement('span');
    val.className = 'share-value';
    val.textContent = value;
    grid.appendChild(val);
  }

  addRow('TOWER', pin.name || '--');
  addRow('LAT', pin.lat.toFixed(5));
  addRow('LNG', pin.lng.toFixed(5));

  // Status badge
  var statusLbl = document.createElement('span');
  statusLbl.className = 'share-label';
  statusLbl.textContent = 'STATUS';
  grid.appendChild(statusLbl);
  var statusVal = document.createElement('span');
  statusVal.className = 'share-value';
  var statusBadge = document.createElement('span');
  var badgeClass = {
    'Active': 'share-badge-active',
    'Damaged': 'share-badge-damaged',
    'Under Maintenance': 'share-badge-maintenance',
  }[pin.status] || 'share-badge-unknown';
  statusBadge.className = 'share-badge ' + badgeClass;
  statusBadge.textContent = (pin.status || 'UNKNOWN').toUpperCase();
  statusVal.appendChild(statusBadge);
  grid.appendChild(statusVal);

  // Verified badge
  var verLbl = document.createElement('span');
  verLbl.className = 'share-label';
  verLbl.textContent = 'VERIFIED';
  grid.appendChild(verLbl);
  var verVal = document.createElement('span');
  verVal.className = 'share-value';
  var verBadge = document.createElement('span');
  verBadge.className = 'share-badge ' + (pin.verified ? 'share-badge-verified' : 'share-badge-unverified');
  verBadge.textContent = pin.verified ? 'YES' : 'NO';
  verVal.appendChild(verBadge);
  grid.appendChild(verVal);

  // Timestamp
  var dateStr = pin.created_at ? new Date(pin.created_at).toISOString().replace('T', ' ').slice(0, 19) + 'Z' : '--';
  addRow('LOGGED', dateStr);

  // Signal data
  if (pin.frequency_ghz) addRow('FREQUENCY', pin.frequency_ghz + ' GHz');
  if (pin.cell_type) addRow('CELL TYPE', pin.cell_type.toUpperCase().replace('_', ' '));
  if (pin.power_dbm) addRow('POWER', pin.power_dbm + ' dBm');
  if (pin.cell_id) addRow('CELL ID', pin.cell_id);
  if (pin.radius_m) addRow('RADIUS', pin.radius_m + ' m');

  // Data quality bar
  var dqScore = pin.data_quality_score || 0;
  var dqInfo = qualityLabel(dqScore);
  var dqLbl = document.createElement('span');
  dqLbl.className = 'share-label';
  dqLbl.textContent = 'DATA QUAL';
  grid.appendChild(dqLbl);
  var dqVal = document.createElement('span');
  dqVal.className = 'share-value';
  var barContainer = document.createElement('span');
  barContainer.className = 'share-quality-bar';
  for (var b = 0; b < 10; b++) {
    var seg = document.createElement('span');
    if (b < Math.round(dqScore / 10)) seg.className = 'filled';
    barContainer.appendChild(seg);
  }
  dqVal.appendChild(barContainer);
  var dqText = document.createTextNode(' ' + dqInfo.label);
  dqVal.appendChild(dqText);
  dqVal.style.color = dqInfo.color;
  grid.appendChild(dqVal);

  panel.appendChild(grid);

  // Photos
  var photos = pin.pin_photos || [];
  if (photos.length) {
    var photosDiv = document.createElement('div');
    photosDiv.className = 'share-photos';
    photos.forEach(function (p) {
      var img = document.createElement('img');
      img.src = photoUrl(p.storage_path);
      img.alt = 'Tower photo';
      photosDiv.appendChild(img);
    });
    panel.appendChild(photosDiv);
  }

  // Comments
  var pinComments = pin.pin_comments || [];
  if (pinComments.length) {
    var authorsMap = {};
    (authors || []).forEach(function (a) { authorsMap[a.owner_id] = a.display_name; });

    var commDiv = document.createElement('div');
    commDiv.className = 'share-comments';
    var commTitle = document.createElement('div');
    commTitle.className = 'share-comments-title';
    commTitle.textContent = '> FIELD NOTES (' + pinComments.length + ')';
    commDiv.appendChild(commTitle);

    pinComments.forEach(function (c) {
      var item = document.createElement('div');
      item.className = 'share-comment';
      var authorSpan = document.createElement('span');
      authorSpan.className = 'share-comment-author';
      authorSpan.textContent = authorsMap[c.owner_id] || 'ANON';
      var dateSpan = document.createElement('span');
      dateSpan.className = 'share-comment-date';
      dateSpan.textContent = c.created_at ? new Date(c.created_at).toISOString().slice(0, 10) : '';
      var bodyDiv = document.createElement('div');
      bodyDiv.className = 'share-comment-body';
      bodyDiv.textContent = c.body;
      item.appendChild(authorSpan);
      item.appendChild(dateSpan);
      item.appendChild(bodyDiv);
      commDiv.appendChild(item);
    });
    panel.appendChild(commDiv);
  }

  // Footer
  var footer = document.createElement('div');
  footer.className = 'share-footer';

  var openBtn = document.createElement('button');
  openBtn.type = 'button';
  openBtn.className = 'share-btn';
  openBtn.textContent = '> OPEN FULL MAP';
  openBtn.addEventListener('click', function () {
    window.location.href = 'index.html?pin=' + pin.id;
  });

  var copyBtn = document.createElement('button');
  copyBtn.type = 'button';
  copyBtn.className = 'share-btn';
  copyBtn.textContent = '> COPY LINK';
  copyBtn.addEventListener('click', function () {
    copyToClipboard(window.location.href);
  });

  footer.appendChild(openBtn);
  footer.appendChild(copyBtn);
  panel.appendChild(footer);

  return panel;
}

// --- Build area popup (condensed) ---
function buildAreaPopup(pin) {
  var container = document.createElement('div');
  container.className = 'pin-popup';
  var grid = document.createElement('div');
  grid.className = 'data-grid';

  function addRow(label, value) {
    var lbl = document.createElement('span');
    lbl.className = 'data-label';
    lbl.textContent = label;
    grid.appendChild(lbl);
    var val = document.createElement('span');
    val.className = 'data-value';
    val.textContent = ': ' + value;
    grid.appendChild(val);
  }

  addRow('TOWER', pin.name || '--');
  addRow('STATUS', (pin.status || 'Unknown').toUpperCase());
  if (pin.frequency_ghz) addRow('FREQ', pin.frequency_ghz + ' GHz');
  if (pin.cell_type) addRow('CELL', pin.cell_type.toUpperCase().replace('_', ' '));
  container.appendChild(grid);
  return container;
}

// ==========================
// MAIN — route by hash
// ==========================
async function init() {
  var hash = window.location.hash || '';

  // Pin share: /#/share/pin/[uuid]
  var pinMatch = hash.match(/^#\/share\/pin\/([0-9a-f-]{36})$/i);
  if (pinMatch) {
    await initPinShare(pinMatch[1]);
    return;
  }

  // Area share: /#/share/area?bbox=s,w,n,e
  var areaMatch = hash.match(/^#\/share\/area\?bbox=([-\d.]+),([-\d.]+),([-\d.]+),([-\d.]+)$/);
  if (areaMatch) {
    await initAreaShare(
      parseFloat(areaMatch[1]), parseFloat(areaMatch[2]),
      parseFloat(areaMatch[3]), parseFloat(areaMatch[4])
    );
    return;
  }

  renderError('INVALID SHARE LINK');
}

async function initPinShare(pinId) {
  // Log view
  try {
    await sb.rpc('log_share_view', {
      target_pin_id: pinId,
      p_referrer: document.referrer || null,
      p_user_agent: navigator.userAgent || null,
    });
  } catch (e) { /* non-critical */ }

  // Fetch pin
  var resp = await sb.from('pins')
    .select('*, pin_photos(id, storage_path), pin_comments(body, created_at, owner_id)')
    .eq('id', pinId)
    .single();

  if (resp.error || !resp.data) {
    renderError('PIN NOT FOUND OR NO LONGER AVAILABLE');
    return;
  }

  var pin = resp.data;

  // Fetch comment authors via RPC (no anon profile leak)
  var authors = [];
  if (pin.pin_comments && pin.pin_comments.length) {
    var authResp = await sb.rpc('get_comment_authors', { p_pin_id: pinId });
    if (authResp.data) authors = authResp.data;
  }

  // Build layout
  var app = document.getElementById('shareApp');
  app.textContent = '';
  var container = document.createElement('div');
  container.className = 'share-container';

  var mapDiv = document.createElement('div');
  mapDiv.id = 'shareMap';
  mapDiv.className = 'share-map';
  container.appendChild(mapDiv);

  var panel = buildPinPanel(pin, pin.pin_comments, authors);
  container.appendChild(panel);
  app.appendChild(container);

  // Init map
  var m = initShareMap('shareMap');
  m.setView([pin.lat, pin.lng], 16);
  L.marker([pin.lat, pin.lng], { icon: createTowerIcon(pin) }).addTo(m);
}

async function initAreaShare(south, west, north, east) {
  // Fetch pins BEFORE creating map to avoid orphaned Leaflet instance on error
  var resp = await sb.from('pins').select('*')
    .gte('lat', south).lte('lat', north)
    .gte('lng', west).lte('lng', east);

  if (resp.error || !resp.data || !resp.data.length) {
    renderError('NO TOWERS FOUND IN THIS AREA');
    return;
  }

  var app = document.getElementById('shareApp');
  app.textContent = '';
  var container = document.createElement('div');
  container.className = 'share-container';

  var mapDiv = document.createElement('div');
  mapDiv.id = 'shareMap';
  mapDiv.className = 'share-map';
  mapDiv.style.flex = '1';
  container.appendChild(mapDiv);
  app.appendChild(container);

  var m = initShareMap('shareMap');
  m.fitBounds([[south, west], [north, east]]);

  resp.data.forEach(function (pin) {
    L.marker([pin.lat, pin.lng], { icon: createTowerIcon(pin) })
      .bindPopup(function () { return buildAreaPopup(pin); },
        { maxWidth: 300, minWidth: 240, className: 'terminal-popup' })
      .addTo(m);
  });

  // Add footer bar for area view
  var footer = document.createElement('div');
  footer.style.cssText = 'position:fixed;bottom:0;left:0;right:0;background:var(--surface);border-top:1px solid var(--border);padding:10px 16px;display:flex;gap:8px;z-index:500;';

  var openBtn = document.createElement('button');
  openBtn.type = 'button';
  openBtn.className = 'share-btn';
  openBtn.textContent = '> OPEN FULL MAP';
  openBtn.addEventListener('click', function () {
    window.location.href = 'index.html?bbox=' + [south, west, north, east].join(',');
  });

  var copyBtn = document.createElement('button');
  copyBtn.type = 'button';
  copyBtn.className = 'share-btn';
  copyBtn.textContent = '> COPY LINK';
  copyBtn.addEventListener('click', function () {
    copyToClipboard(window.location.href);
  });

  footer.appendChild(openBtn);
  footer.appendChild(copyBtn);
  document.body.appendChild(footer);
}

// Boot
init();
```

- [ ] **Step 2: Test pin share locally**

Open `share.html#/share/pin/[a-valid-pin-id]` in browser. Verify:
- Map renders centered on pin with SVG tower icon
- Data panel shows all pin fields
- Photos load from Supabase storage
- Comments show with author names
- OPEN FULL MAP and COPY LINK buttons work

- [ ] **Step 3: Test area share locally**

Open `share.html#/share/area?bbox=40.42,-3.72,40.45,-3.68` in browser. Verify:
- Map fits to bounds
- Pins render with tower icons and condensed popups
- Footer buttons work

- [ ] **Step 4: Commit**

```bash
git add share.html js/share.js
git commit -m "feat: add standalone share page for read-only pin/area links"
```

---

## Chunk 3: Main App Integration

### Task 3: Update db.js — add share_enabled to rowToPin + view count wrapper

**Files:**
- Modify: `js/db.js:96-99`

- [ ] **Step 1: Add share_enabled to rowToPin**

In `js/db.js`, find the `rowToPin` function. After the `verified: row.verified || false,` line (line 96) and before `photos: photos,` (line 97), add:

```js
    share_enabled: row.share_enabled !== false,
```

- [ ] **Step 2: Add getViewCount RPC wrapper**

At the end of `js/db.js` (before the final `clearCachedProfile` export), add:

```js
export async function getViewCount(pinId) {
  var { data, error } = await sb.rpc('get_pin_view_count', { p_pin_id: pinId });
  if (error) return 0;
  return data || 0;
}
```

- [ ] **Step 3: Commit**

```bash
git add js/db.js
git commit -m "feat(db): add share_enabled to rowToPin and getViewCount RPC"
```

---

### Task 4: Add SHARE button + view count to pin popup

**Files:**
- Modify: `js/map.js:298-323` (ownership section)

- [ ] **Step 1: Import getViewCount**

At the top of `js/map.js`, find the import from `./db.js` and add `getViewCount`:

```js
import { ..., getViewCount } from './db.js';
```

Check the current import line to see what's already imported and add `getViewCount` to it.

- [ ] **Step 2: Add SHARE button after the comments section**

In the `buildPopupElement` function, find the admin verify button section (around line 455-469). After it (before `return container;` at line 471), add the share button visible to all authenticated users:

```js
  // --- Share button ---
  if (userId) {
    var shareBtn = document.createElement('button');
    shareBtn.className = 'edit-btn';
    shareBtn.textContent = '> SHARE PIN';
    shareBtn.addEventListener('click', function () {
      var url = window.location.origin + '/share.html#/share/pin/' + pin.id;
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(url).then(function () {
          shareBtn.textContent = '> LINK COPIED';
          setTimeout(function () { shareBtn.textContent = '> SHARE PIN'; }, 2000);
        });
      } else {
        var ta = document.createElement('textarea');
        ta.value = url;
        ta.style.cssText = 'position:fixed;left:-9999px';
        document.body.appendChild(ta);
        ta.select();
        document.execCommand('copy');
        ta.remove();
        shareBtn.textContent = '> LINK COPIED';
        setTimeout(function () { shareBtn.textContent = '> SHARE PIN'; }, 2000);
      }
    });
    container.appendChild(shareBtn);
  }
```

- [ ] **Step 3: Add view count row for owner**

In the `buildPopupElement` function, inside the `if (isOwner)` block (after the edit button at line 307), add async view count loading:

```js
    // View count (owner only)
    getViewCount(pin.id).then(function (count) {
      if (count > 0) {
        var viewRow = document.createElement('div');
        viewRow.className = 'popup-views';
        viewRow.textContent = 'SHARE VIEWS: ' + count;
        viewRow.style.cssText = 'color:var(--muted);font-size:0.6rem;margin-top:4px;letter-spacing:0.08em;';
        editBtn.parentNode.insertBefore(viewRow, editBtn);
      }
    });
```

- [ ] **Step 4: Commit**

```bash
git add js/map.js
git commit -m "feat: add SHARE button and view count to pin popup"
```

---

### Task 5: Add handleInboundParams to app.js

**Files:**
- Modify: `js/app.js:269-280` (onAuthenticated callback)

- [ ] **Step 1: Add handleInboundParams function**

Add this function in `js/app.js`, before the `initAuth` call (before line 269):

```js
// --- Inbound share link params ---
function handleInboundParams() {
  var params = new URLSearchParams(window.location.search);
  var pinId = params.get('pin');
  var bbox = params.get('bbox');

  if (pinId) {
    // Fly to shared pin and open popup
    var cache = getPinsCache();
    var pin = cache[pinId];
    if (pin) {
      var m = getMarkers();
      map.flyTo([pin.lat, pin.lng], 17);
      setTimeout(function () {
        if (m[pinId]) m[pinId].openPopup();
      }, 1300);
    }
    window.history.replaceState({}, '', window.location.pathname);
  } else if (bbox) {
    var parts = bbox.split(',').map(Number);
    if (parts.length === 4) {
      map.fitBounds([[parts[0], parts[1]], [parts[2], parts[3]]]);
    }
    window.history.replaceState({}, '', window.location.pathname);
  }
}
```

- [ ] **Step 2: Call handleInboundParams after pin load**

In the `onAuthenticated` callback (around line 274-279), add after `refreshWeather();`:

```js
Change the existing `loadAllPins();` call (line 274) to chain the inbound handler:

```js
    loadAllPins().then(handleInboundParams);
```

This replaces the bare `loadAllPins();` call — don't add a second one.
```

The 2-second delay ensures pins are loaded and markers rendered before trying to fly to one.

- [ ] **Step 3: Commit**

```bash
git add js/app.js
git commit -m "feat: handle inbound ?pin= and ?bbox= params from share links"
```

---

### Task 6: Add SHARE AREA button to sidebar

**Files:**
- Modify: `js/providers.js:271-276` (before logout divider)

- [ ] **Step 1: Add share area section**

In `js/providers.js`, find the `// Sign out button (bottom of panel)` comment (around line 271). Insert BEFORE it:

```js
  // Divider — Share
  var shareDivider = document.createElement('div');
  shareDivider.className = 'tile-switcher-divider';
  panel.appendChild(shareDivider);

  // SHARE AREA button
  var shareAreaBtn = document.createElement('button');
  shareAreaBtn.type = 'button';
  shareAreaBtn.className = 'geo-snap-btn';
  shareAreaBtn.textContent = '> SHARE VISIBLE AREA';
  shareAreaBtn.addEventListener('click', function () {
    var bounds = map.getBounds();
    var bbox = [
      bounds.getSouth().toFixed(5),
      bounds.getWest().toFixed(5),
      bounds.getNorth().toFixed(5),
      bounds.getEast().toFixed(5),
    ].join(',');
    var url = window.location.origin + '/share.html#/share/area?bbox=' + bbox;
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(url).then(function () {
        shareAreaBtn.textContent = '> LINK COPIED';
        setTimeout(function () { shareAreaBtn.textContent = '> SHARE VISIBLE AREA'; }, 2000);
      });
    } else {
      var ta = document.createElement('textarea');
      ta.value = url;
      ta.style.cssText = 'position:fixed;left:-9999px';
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
      shareAreaBtn.textContent = '> LINK COPIED';
      setTimeout(function () { shareAreaBtn.textContent = '> SHARE VISIBLE AREA'; }, 2000);
    }
  });
  panel.appendChild(shareAreaBtn);
```

- [ ] **Step 2: Commit**

```bash
git add js/providers.js
git commit -m "feat: add SHARE VISIBLE AREA button to sidebar"
```

---

### Task 7: End-to-end verification

- [ ] **Step 1: Test pin share flow**

1. Open main app, authenticate
2. Click a pin popup → click SHARE PIN → verify link copied
3. Open the copied link in an incognito window (no auth)
4. Verify: map loads, data panel shows, photos load, comments show with author names
5. Click OPEN FULL MAP → verify redirect to main app with pin param

- [ ] **Step 2: Test area share flow**

1. In main app sidebar, click SHARE VISIBLE AREA
2. Open copied link in incognito
3. Verify: map fits to bounds, pins render with condensed popups

- [ ] **Step 3: Test view count**

1. Share a pin link, open it 2-3 times in incognito
2. Back in main app, open that pin popup as owner
3. Verify SHARE VIEWS count appears and matches

- [ ] **Step 4: Test share_enabled = false**

In Supabase dashboard:
```sql
UPDATE pins SET share_enabled = false WHERE id = '[test-pin-id]';
```
Open the share link for that pin. Verify error message appears.

- [ ] **Step 5: Final commit**

```bash
git add supabase-share.sql share.html js/share.js js/map.js js/db.js js/app.js js/providers.js
git commit -m "feat: complete share link system"
```
