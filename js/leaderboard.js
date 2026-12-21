import { sb, getCurrentUserId, updateDisplayName } from './db.js';
import { showToast } from './ui.js';

let panelEl = null;
let listEl = null;
let expandedEl = null;
let nameInputEl = null;
let nameSectionEl = null;
let closeBtnEl = null;
let filterButtons = {};
let activeFilter = 'all_time';
let isOpen = false;
// Bumped on every refresh so a slow response can't paint over a newer one.
let refreshSeq = 0;

// ---- Rank thresholds (for progress bar) ----
// `label` is the value stored in the database; `name` is what people read.
var RANKS = [
  { label: 'OBSERVER', name: 'Observer', min: 0 },
  { label: 'FIELD TECH', name: 'Field tech', min: 100 },
  { label: 'SURVEYOR', name: 'Surveyor', min: 500 },
  { label: 'ANALYST', name: 'Analyst', min: 1500 },
  { label: 'TRUSTED AGENT', name: 'Trusted agent', min: 5000 },
  { label: 'ELITE MAPPER', name: 'Elite mapper', min: 15000 },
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
  return Math.max(0, Math.min(100, Math.round(((effectiveScore - currentMin) / (nextRank.min - currentMin)) * 100)));
}

// ---- Format helpers ----
function sentenceCase(text) {
  var s = String(text || '').replace(/_/g, ' ').trim().toLowerCase();
  return s ? s.charAt(0).toUpperCase() + s.slice(1) : '';
}

function fmtScore(n) {
  return n != null ? n.toLocaleString() : '0';
}

function fmtRank(label) {
  var found = RANKS.find(function (r) { return r.label === label; });
  return found ? found.name : (sentenceCase(label) || RANKS[0].name);
}

function fmtCount(n, singular, plural) {
  var count = n || 0;
  return count + ' ' + (count === 1 ? singular : plural);
}

function fmtEventType(t) {
  var map = {
    'pin_created': 'Pin created',
    'scan_confirmed': 'Scan confirmed',
    'has_frequency': 'Frequency added',
    'has_power_dbm': 'Power added',
    'has_cell_id': 'Cell ID added',
    'has_measurement_device': 'Device added',
    'has_radius': 'Radius added',
    'has_photo': 'Photo added',
    'pin_verified': 'Pin verified',
    'pin_disputed': 'Pin disputed',
    'dispute_resolved': 'Dispute resolved',
  };
  return map[t] || sentenceCase(t);
}

function fmtDate(iso) {
  if (!iso) return '';
  var d = new Date(iso);
  if (isNaN(d.getTime())) return '';
  try {
    return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  } catch (e) {
    return (d.getMonth() + 1).toString().padStart(2, '0') + '-' + d.getDate().toString().padStart(2, '0');
  }
}

// ---- Safe DOM clear helper ----
function clearChildren(el) {
  while (el.firstChild) el.removeChild(el.firstChild);
}

// ---- Data fetching ----
// True when the request failed because the viewer has no valid session.
function isAuthError(error) {
  if (!error) return false;
  var code = String(error.code || '');
  var status = Number(error.status || 0);
  var msg = String(error.message || '').toLowerCase();
  return status === 401 || status === 403 ||
    code === '42501' || code === 'PGRST301' || code === 'PGRST302' || code === 'PGRST303' ||
    msg.indexOf('jwt') !== -1 ||
    msg.indexOf('permission denied') !== -1 ||
    msg.indexOf('not authenticated') !== -1 ||
    msg.indexOf('not authorized') !== -1 ||
    msg.indexOf('unauthorized') !== -1;
}

// Resolves to { entries, error }. Never throws.
async function fetchLeaderboard(filter) {
  var fn = filter === 'weekly' ? 'get_leaderboard_weekly' : 'get_leaderboard_all_time';
  try {
    var { data, error } = await sb.rpc(fn, { p_limit: 50 });
    if (error) {
      console.error('[leaderboard]', error);
      return { entries: [], error: error };
    }
    return { entries: data || [], error: null };
  } catch (err) {
    console.error('[leaderboard]', err);
    return { entries: [], error: err || new Error('Request failed') };
  }
}

// Resolves to { events, error }. Never throws.
async function fetchMyActivity() {
  try {
    var { data, error } = await sb.rpc('get_my_recent_activity', { p_limit: 10 });
    if (error) {
      console.error('[leaderboard] activity:', error);
      return { events: [], error: error };
    }
    return { events: data || [], error: null };
  } catch (err) {
    console.error('[leaderboard] activity:', err);
    return { events: [], error: err || new Error('Request failed') };
  }
}

// ---- Filters ----
function setFilter(filter) {
  activeFilter = filter;
  Object.keys(filterButtons).forEach(function (key) {
    var active = key === filter;
    filterButtons[key].className = 'lb-filter-btn' + (active ? ' active' : '');
    filterButtons[key].setAttribute('aria-pressed', active ? 'true' : 'false');
  });
}

function buildFilterButton(filter, label) {
  var btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'lb-filter-btn';
  btn.textContent = label;
  btn.addEventListener('click', function () {
    setFilter(filter);
    refreshList();
  });
  filterButtons[filter] = btn;
  return btn;
}

// ---- Build panel DOM ----
function buildPanel() {
  panelEl = document.createElement('div');
  panelEl.className = 'leaderboard-panel';
  panelEl.setAttribute('role', 'dialog');
  panelEl.setAttribute('aria-label', 'Ranking');

  // Header
  var header = document.createElement('div');
  header.className = 'lb-header';
  var title = document.createElement('span');
  title.className = 'lb-title';
  title.textContent = 'Ranking';
  closeBtnEl = document.createElement('button');
  closeBtnEl.type = 'button';
  closeBtnEl.className = 'lb-panel-close';
  closeBtnEl.textContent = 'Close';
  closeBtnEl.setAttribute('aria-label', 'Close ranking');
  // Comfortable touch target regardless of the stylesheet's padding
  closeBtnEl.style.minWidth = '44px';
  closeBtnEl.style.minHeight = '44px';
  closeBtnEl.addEventListener('click', closeLeaderboard);
  header.appendChild(title);
  header.appendChild(closeBtnEl);
  panelEl.appendChild(header);

  // Filters
  var filters = document.createElement('div');
  filters.className = 'lb-filters';
  filters.setAttribute('role', 'group');
  filters.setAttribute('aria-label', 'Ranking period');
  filters.appendChild(buildFilterButton('all_time', 'All time'));
  filters.appendChild(buildFilterButton('weekly', 'This week'));
  setFilter(activeFilter);
  panelEl.appendChild(filters);

  // List container
  listEl = document.createElement('div');
  listEl.className = 'lb-list';
  panelEl.appendChild(listEl);

  // Edit name section (always at bottom)
  var nameSection = document.createElement('div');
  nameSection.className = 'lb-edit-name';
  nameSectionEl = nameSection;
  var nameLabel = document.createElement('label');
  nameLabel.className = 'lb-edit-name-label';
  nameLabel.textContent = 'Display name';
  nameLabel.htmlFor = 'lbNameInput';
  nameSection.appendChild(nameLabel);

  var nameRow = document.createElement('div');
  nameRow.className = 'lb-edit-name-row';
  nameInputEl = document.createElement('input');
  nameInputEl.type = 'text';
  nameInputEl.id = 'lbNameInput';
  nameInputEl.className = 'lb-name-input';
  nameInputEl.maxLength = 20;
  nameInputEl.readOnly = true;
  nameInputEl.autocomplete = 'off';
  nameInputEl.spellcheck = false;
  nameInputEl.addEventListener('input', function () {
    nameInputEl.value = nameInputEl.value.toUpperCase().replace(/[^A-Z0-9_]/g, '');
  });

  var nameEditBtn = document.createElement('button');
  nameEditBtn.type = 'button';
  nameEditBtn.className = 'lb-name-btn';
  nameEditBtn.textContent = 'Edit';

  var nameError = document.createElement('div');
  nameError.className = 'lb-name-error';
  nameError.setAttribute('role', 'alert');
  nameError.style.display = 'none';

  var savingName = false;
  nameEditBtn.addEventListener('click', async function () {
    if (savingName) return;
    if (nameInputEl.readOnly) {
      nameInputEl.readOnly = false;
      nameInputEl.focus();
      nameEditBtn.textContent = 'Save';
    } else {
      var val = nameInputEl.value.trim();
      if (!/^[A-Z0-9_]{3,20}$/.test(val)) {
        nameError.textContent = 'Use 3 to 20 characters: letters, numbers or underscores.';
        nameError.style.display = '';
        return;
      }
      nameError.style.display = 'none';
      savingName = true;
      nameEditBtn.disabled = true;
      try {
        await updateDisplayName(val);
        nameInputEl.readOnly = true;
        nameEditBtn.textContent = 'Edit';
        showToast('Display name updated.', 'success');
        refreshList();
      } catch (err) {
        var msg = (err && err.message) || '';
        if (msg.includes('unique') || msg.includes('duplicate')) {
          msg = 'That name is already taken.';
        } else if (!msg) {
          msg = "Couldn't save that name. Try again.";
        }
        nameError.textContent = msg;
        nameError.style.display = '';
      } finally {
        savingName = false;
        nameEditBtn.disabled = false;
      }
    }
  });

  nameInputEl.addEventListener('keydown', function (e) {
    if (e.key === 'Enter' && !nameInputEl.readOnly) {
      e.preventDefault();
      nameEditBtn.click();
    }
  });

  nameRow.appendChild(nameInputEl);
  nameRow.appendChild(nameEditBtn);
  nameSection.appendChild(nameRow);
  nameSection.appendChild(nameError);
  panelEl.appendChild(nameSection);

  document.body.appendChild(panelEl);
}

// ---- List states ----
// kind: 'loading' | 'empty' | 'error' | 'signin'. Reuses the .lb-empty block
// so every state is styled, and adds a modifier class for each one.
function renderState(kind, message, onRetry) {
  clearChildren(listEl);
  expandedEl = null;
  listEl.setAttribute('aria-busy', kind === 'loading' ? 'true' : 'false');

  var box = document.createElement('div');
  box.className = 'lb-empty lb-state lb-state-' + kind;
  box.setAttribute('role', kind === 'error' ? 'alert' : 'status');

  var text = document.createElement('div');
  text.className = 'lb-state-text';
  text.textContent = message;
  box.appendChild(text);

  if (onRetry) {
    var retry = document.createElement('button');
    retry.type = 'button';
    retry.className = 'lb-name-btn lb-retry-btn';
    retry.textContent = 'Try again';
    retry.style.minHeight = '44px';
    retry.style.marginTop = '12px';
    retry.addEventListener('click', onRetry);
    box.appendChild(retry);
  }

  listEl.appendChild(box);
}

function setNameSectionVisible(visible) {
  if (nameSectionEl) nameSectionEl.style.display = visible ? '' : 'none';
}

// ---- Render entries ----
async function refreshList() {
  if (!listEl) return;
  var seq = ++refreshSeq;
  var filter = activeFilter;

  var myId = getCurrentUserId();
  setNameSectionVisible(!!myId);

  if (!myId) {
    renderState('signin', 'Sign in to see the ranking.');
    return;
  }

  renderState('loading', 'Loading the ranking\u2026');

  var result = await fetchLeaderboard(filter);
  // A newer refresh (another filter click, a reopen) owns the list now.
  if (seq !== refreshSeq) return;

  if (result.error) {
    if (isAuthError(result.error)) {
      setNameSectionVisible(false);
      renderState('signin', 'Sign in to see the ranking.');
    } else {
      renderState('error', "Couldn't load the ranking. Try again.", refreshList);
    }
    return;
  }

  var entries = result.entries;
  if (!entries.length) {
    renderState('empty', filter === 'weekly'
      ? 'No points scored this week yet.'
      : 'No one has scored yet. Add a tower to get on the board.');
    return;
  }

  clearChildren(listEl);
  expandedEl = null;
  listEl.setAttribute('aria-busy', 'false');

  entries.forEach(function (entry, idx) {
    var rank = idx + 1;
    var isMe = entry.user_id === myId;
    var score = filter === 'weekly'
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
    rankSpan.textContent = '#' + rank;
    var nameSpan = document.createElement('span');
    nameSpan.className = 'lb-name';
    nameSpan.textContent = ' ' + (entry.display_name || 'Anonymous');
    if (isMe) {
      var youTag = document.createElement('span');
      youTag.className = 'lb-you-tag';
      youTag.textContent = ' You';
      nameSpan.appendChild(youTag);
    }
    var scoreSpan = document.createElement('span');
    scoreSpan.className = 'lb-score';
    scoreSpan.textContent = fmtScore(score) + ' pts';
    var multSpan = document.createElement('span');
    multSpan.className = 'lb-mult';
    multSpan.textContent = (entry.accuracy_multiplier || 1).toFixed(2) + '\u00D7';
    multSpan.title = 'Accuracy multiplier';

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
    barLabel.textContent = accuracyPct + '% accuracy';
    row.appendChild(barWrap);
    row.appendChild(barLabel);

    // Stats line
    var stats = document.createElement('div');
    stats.className = 'lb-entry-stats';
    stats.textContent = fmtCount(entry.total_pins, 'pin', 'pins') + ' \u00B7 ' +
      (entry.verified_pins || 0) + ' verified \u00B7 ' +
      (entry.disputed_pins || 0) + ' disputed';
    row.appendChild(stats);

    listEl.appendChild(row);

    // Own entry: click (or Enter / Space) to expand
    if (isMe) {
      row.style.cursor = 'pointer';
      row.tabIndex = 0;
      row.setAttribute('role', 'button');
      row.setAttribute('aria-expanded', 'false');
      row.setAttribute('aria-label', 'Your ranking details');

      var toggleDetails = function () {
        if (expandedEl) {
          expandedEl.remove();
          expandedEl = null;
          row.setAttribute('aria-expanded', 'false');
          return;
        }
        row.setAttribute('aria-expanded', 'true');
        expandInline(entry, row);
      };
      row.addEventListener('click', toggleDetails);
      row.addEventListener('keydown', function (e) {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          toggleDetails();
        }
      });

      // Set name input (unless the viewer is in the middle of editing it)
      if (nameInputEl && nameInputEl.readOnly) {
        nameInputEl.value = entry.display_name || '';
      }
    }
  });
}

async function expandInline(entry, afterEl) {
  var effectiveScore = Math.round((entry.total_score || 0) * (entry.accuracy_multiplier || 1));
  var nextRank = getNextRank(effectiveScore);
  var progress = getRankProgress(effectiveScore, entry.rank_label || 'OBSERVER');

  // Local reference: the module-level one can be cleared while we await.
  var el = document.createElement('div');
  el.className = 'lb-expanded';
  expandedEl = el;

  // Rank info
  var rankLine = document.createElement('div');
  rankLine.className = 'lb-exp-line';
  rankLine.textContent = 'Rank: ' + fmtRank(entry.rank_label || 'OBSERVER');
  el.appendChild(rankLine);

  if (nextRank) {
    var nextLine = document.createElement('div');
    nextLine.className = 'lb-exp-line';
    var toGo = nextRank.min - effectiveScore;
    nextLine.textContent = 'Next: ' + nextRank.name + ' at ' + fmtScore(nextRank.min) + ' pts';
    var toGoSpan = document.createElement('span');
    toGoSpan.className = 'lb-muted';
    toGoSpan.textContent = ' (' + fmtScore(toGo) + ' to go)';
    nextLine.appendChild(toGoSpan);
    el.appendChild(nextLine);
  }

  // Progress bar
  var progBar = document.createElement('div');
  progBar.className = 'lb-progress-bar';
  progBar.setAttribute('role', 'progressbar');
  progBar.setAttribute('aria-label', 'Progress to the next rank');
  progBar.setAttribute('aria-valuemin', '0');
  progBar.setAttribute('aria-valuemax', '100');
  progBar.setAttribute('aria-valuenow', String(progress));
  var progFill = document.createElement('div');
  progFill.className = 'lb-progress-fill';
  progFill.style.width = progress + '%';
  progBar.appendChild(progFill);
  el.appendChild(progBar);

  // Photos
  var photoLine = document.createElement('div');
  photoLine.className = 'lb-exp-line';
  photoLine.textContent = 'Photos: ' + (entry.total_photos || 0) + ' uploaded';
  el.appendChild(photoLine);

  // Recent activity
  var actTitle = document.createElement('div');
  actTitle.className = 'lb-exp-section';
  actTitle.textContent = 'Recent activity';
  el.appendChild(actTitle);

  var actStatus = document.createElement('div');
  actStatus.className = 'lb-activity-row lb-muted';
  actStatus.textContent = 'Loading\u2026';
  el.appendChild(actStatus);

  // Show the details straight away; the activity fills in when it arrives.
  afterEl.after(el);

  var result = await fetchMyActivity();
  // Collapsed or replaced while loading: nothing left to fill in.
  if (expandedEl !== el || !el.isConnected) return;

  if (result.error) {
    actStatus.textContent = "Couldn't load your recent activity.";
    return;
  }
  if (!result.events.length) {
    actStatus.textContent = 'No recent activity yet.';
    return;
  }

  actStatus.remove();
  result.events.forEach(function (evt) {
    var points = Number(evt.points) || 0;
    var date = fmtDate(evt.created_at);
    var actRow = document.createElement('div');
    actRow.className = 'lb-activity-row';
    var pointsSpan = document.createElement('span');
    pointsSpan.className = points >= 0 ? 'lb-points-pos' : 'lb-points-neg';
    pointsSpan.textContent = (points >= 0 ? '+' : '\u2212') + Math.abs(points);
    actRow.appendChild(pointsSpan);
    actRow.appendChild(document.createTextNode(
      ' ' + fmtEventType(evt.event_type) +
      (evt.pin_name ? ' \u2014 ' + evt.pin_name : '') +
      (date ? ' \u2014 ' + date : '')
    ));
    el.appendChild(actRow);
  });
}

// ---- Public API ----
export function initLeaderboard() {
  buildPanel();
}

export function togglePanel() {
  if (!panelEl) return;
  isOpen = !isOpen;
  panelEl.classList.toggle('open', isOpen);
  if (isOpen) {
    refreshList();
  } else {
    // Drop any response still in flight for the panel we just closed.
    refreshSeq++;
  }
  return isOpen;
}

export function closeLeaderboard() {
  if (!panelEl) return;
  isOpen = false;
  refreshSeq++;
  panelEl.classList.remove('open');
}

export function isLeaderboardOpen() { return isOpen; }
