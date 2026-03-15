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
  closeBtn.className = 'lb-panel-close';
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
      ? Math.max(0, Math.min(100, Math.round(
          (((entry.verified_pins || 0) / entry.total_pins) -
           ((entry.disputed_pins || 0) / entry.total_pins) * 1.5) * 100)))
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
