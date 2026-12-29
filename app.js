(function () {
  'use strict';

  const H = window.Habits;
  if (!H) return;

  const $ = function (id) { return document.getElementById(id); };
  const ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
  function esc(value) { return String(value).replace(/[&<>"']/g, function (c) { return ESC[c]; }); }
  function fmt(n) { return Number(n).toLocaleString('en-US'); }
  function pctText(ratio) {
    if (ratio === null || ratio === undefined || !Number.isFinite(Number(ratio))) return '—';
    return Math.round(Number(ratio) * 100) + '%';
  }
  function plural(n, one, many) { return n === 1 ? one : (many || one + 's'); }

  const THEMES = ['reckoner', 'catppuccin', 'gruvbox', 'everforest', 'nord', 'mono'];
  const MODES = ['dark', 'light'];
  const LEGACY_KEYS = { state: H.STORAGE_KEY, theme: 'reckoner.theme', mode: 'reckoner.mode' };
  const DEFAULT_SETTINGS = {
    theme: 'reckoner', mode: 'dark', timezone: 'UTC',
    reminderEnabled: false, reminderTime: '09:00', reminderUrl: '', reminderType: 'ntfy'
  };
  const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
  const DAY_LABELS = ['Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa', 'Su'];

  let now = new Date();
  let today = H.today(now);
  let state = null;
  let revision = null;
  let currentUser = null;
  let sessionGen = 0;
  let authMode = 'login';
  let viewMonth = { year: today.getFullYear(), month: today.getMonth() };
  let lastChartWidth = 0;
  let settings = Object.assign({}, DEFAULT_SETTINGS);
  let saving = false;
  let dirty = false;
  let retryTimer = null;
  let intervalStarted = false;
  let refreshInFlight = false;
  let lastRefreshAt = 0;
  let usersList = [];
  let usersPendingDelete = null;
  let usersPendingReset = null;
  let habitEditingId = null;
  let habitFromManage = false;
  let dayModalKey = null;
  let activeModal = null;
  let modalReturnFocus = null;
  let modalReturnFocusKey = null;
  let confirmResolver = null;
  let conflictResolver = null;

  function habitColor(h) {
    if (H.isColorToken(h.color)) return 'var(--habit-' + h.color.slice(1) + ')';
    if (H.isHexColor(h.color)) return h.color.toLowerCase();
    return 'var(--habit-1)';
  }

  function isValidTimezone(value) {
    if (typeof value !== 'string' || !value.trim() || value.length > 64) return false;
    try { new Intl.DateTimeFormat('en-US', { timeZone: value.trim() }); return true; }
    catch (err) { return false; }
  }

  function isValidHttpUrl(value) {
    if (typeof value !== 'string' || !value.trim() || value.trim().length > 500) return false;
    try {
      const parsed = new URL(value.trim());
      return parsed.protocol === 'http:' || parsed.protocol === 'https:';
    } catch (err) { return false; }
  }

  function sanitizeSettings(input, fallback) {
    const fb = Object.assign({}, DEFAULT_SETTINGS, fallback && typeof fallback === 'object' ? fallback : {});
    const src = input && typeof input === 'object' ? input : {};
    const enabledRaw = src.reminderEnabled;
    let reminderEnabled = fb.reminderEnabled;
    if (typeof enabledRaw === 'boolean') reminderEnabled = enabledRaw;
    else if (enabledRaw === 'true' || enabledRaw === '1') reminderEnabled = true;
    else if (enabledRaw === 'false' || enabledRaw === '0') reminderEnabled = false;
    return {
      theme: THEMES.indexOf(src.theme) !== -1 ? src.theme : fb.theme,
      mode: MODES.indexOf(src.mode) !== -1 ? src.mode : fb.mode,
      timezone: isValidTimezone(src.timezone) ? src.timezone.trim() : fb.timezone,
      reminderEnabled: reminderEnabled,
      reminderTime: typeof src.reminderTime === 'string' && TIME_RE.test(src.reminderTime) ? src.reminderTime : fb.reminderTime,
      reminderUrl: typeof src.reminderUrl === 'string'
        ? (src.reminderUrl.trim() === '' ? '' : (isValidHttpUrl(src.reminderUrl) ? src.reminderUrl.trim() : fb.reminderUrl))
        : fb.reminderUrl,
      reminderType: (src.reminderType === 'ntfy' || src.reminderType === 'webhook') ? src.reminderType : fb.reminderType
    };
  }

  function scheduleLabel(days) {
    const mask = H.habitDays({ days: days });
    if (mask === H.DEFAULT_DAYS) return 'daily';
    const out = [];
    for (let i = 0; i < 7; i++) if (mask[i] === '1') out.push(DAY_LABELS[i]);
    return out.join(' ');
  }

  /* Consistency covers every calendar day the service has been in use: from the day the
     account was created (or the earliest logged/habit day, whichever is earliest) through today. */
  function trackingStartDate() {
    let start = today;
    if (currentUser && Number(currentUser.createdAt) > 0) {
      const joined = H.today(new Date(Number(currentUser.createdAt)));
      if (joined.getTime() < start.getTime()) start = joined;
    }
    const keys = Object.keys(state && state.log ? state.log : {}).filter(function (k) { return !!H.parseKey(k); }).sort();
    if (keys.length) {
      const first = H.parseKey(keys[0]);
      if (first.getTime() < start.getTime()) start = first;
    }
    if (state && Array.isArray(state.habits)) {
      state.habits.forEach(function (h) {
        const d = H.parseKey(H.habitStart(h));
        if (d && d.getTime() < start.getTime()) start = d;
      });
    }
    return start;
  }

  function todayKey() { return H.dateKey(today); }

  /* ---------- server-side CSV persistence ---------- */

  function saveTimeText(date) {
    try { return (date || new Date()).toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', hour12: false }); }
    catch (err) { return ''; }
  }

  function setSaveStatus(message, isError) {
    const el = $('save-status');
    if (!el) return;
    el.textContent = message;
    if (el.parentElement) el.parentElement.classList.toggle('is-error', !!isError);
    const alertEl = $('save-alert');
    if (alertEl) alertEl.textContent = isError ? message : '';
  }

  function scheduleRetry() {
    if (retryTimer) return;
    const gen = sessionGen;
    retryTimer = window.setTimeout(function () {
      retryTimer = null;
      if (gen === sessionGen && dirty) flush();
    }, 2000);
  }

  function clearRetryTimer() {
    if (retryTimer) { window.clearTimeout(retryTimer); retryTimer = null; }
  }

  function persist() {
    if (!state) return;
    dirty = true;
    flush();
  }

  function applyServerSnapshot(data) {
    if (!data || typeof data !== 'object') return;
    if (data.state) state = H.sanitizeState(data.state);
    if (data.settings) settings = sanitizeSettings(data.settings, settings);
    if (typeof data.revision === 'string') revision = data.revision;
    applyTheme();
  }

  /* Saves are serialized so rapid clicks never race each other; every request carries
     the last known revision so a stale tab gets a 409 instead of overwriting newer data.
     On 409 the conflict modal offers a safe default (keep server version) before anything
     local is dropped. */
  async function flush() {
    if (saving || !state) return;
    const gen = sessionGen;
    saving = true;
    while (dirty && state && gen === sessionGen) {
      dirty = false;
      setSaveStatus('saving…', false);
      const body = JSON.stringify({
        state: state,
        settings: settings,
        baseRevision: revision,
        asOf: H.dateKey(today)
      });
      let res;
      try {
        res = await fetch('/api/state', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
          body: body
        });
      } catch (err) {
        if (gen !== sessionGen) return;
        dirty = true;
        setSaveStatus('save failed — retry', true);
        saving = false;
        scheduleRetry();
        return;
      }
      if (gen !== sessionGen) return;

      if (res.status === 401) { saving = false; endSession('Session expired — sign in again.'); return; }

      if (res.status === 409) {
        let latest = null;
        try { latest = await res.json(); } catch (err) { latest = null; }
        if (gen !== sessionGen) return;
        saving = false;
        if (!latest || !latest.state) {
          dirty = true;
          setSaveStatus('save conflict — retry', true);
          scheduleRetry();
          return;
        }
        const choice = await showConflict(latest, 'Another tab or device saved changes on the server. Your local edits are still here — choose which version to keep.');
        if (gen !== sessionGen) return;
        if (choice === 'mine' && latest.revision) {
          revision = latest.revision;
          dirty = true;
          setSaveStatus('saving…', false);
          flush();
          return;
        }
        applyServerSnapshot(latest);
        dirty = false;
        render();
        setSaveStatus('changed elsewhere — loaded server version', true);
        return;
      }

      if (!res.ok) {
        dirty = true;
        setSaveStatus('save failed — retry', true);
        saving = false;
        scheduleRetry();
        return;
      }

      try {
        const data = await res.json();
        if (gen !== sessionGen) return;
        revision = data.revision;
      } catch (err) {
        if (gen !== sessionGen) return;
        dirty = true;
        setSaveStatus('save failed — retry', true);
        saving = false;
        scheduleRetry();
        return;
      }
      setSaveStatus('saved ' + saveTimeText(), false);
    }
    if (gen !== sessionGen) return;
    saving = false;
    if (dirty) flush();
  }

  async function postRevisioned(url, makeBody, gen) {
    const g = gen === undefined ? sessionGen : gen;
    for (let attempt = 0; attempt < 3; attempt++) {
      const body = Object.assign({}, makeBody ? makeBody() : {}, { baseRevision: revision });
      let res;
      try {
        res = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
          body: JSON.stringify(body)
        });
      } catch (err) {
        return { error: 'Cannot reach server — try again.' };
      }
      if (g !== sessionGen) return { error: 'Session changed.' };
      if (res.status === 401) { endSession('Session expired — sign in again.'); return { error: 'Session expired.' }; }
      if (res.status === 409) {
        let latest = null;
        try { latest = await res.json(); } catch (err) { latest = null; }
        if (g !== sessionGen) return { error: 'Session changed.' };
        if (!latest || !latest.state) return { error: 'Save conflict — reload and try again.' };
        const choice = await showConflict(latest, 'Another tab or device saved changes on the server. Choose which version to keep before continuing.');
        if (g !== sessionGen) return { error: 'Session changed.' };
        if (choice === 'server') {
          applyServerSnapshot(latest);
          dirty = false;
          render();
          setSaveStatus('changed elsewhere — loaded server version', true);
          return { server: true };
        }
        if (latest.revision) { revision = latest.revision; continue; }
        return { error: 'Save conflict — try again.' };
      }
      const data = await res.json().catch(function () { return {}; });
      if (!res.ok) return { error: data.error || 'Something went wrong.' };
      return { data: data };
    }
    return { error: 'Save conflict — try again.' };
  }

  /* Refresh a tab when it regains focus, but only when there are no pending local edits.
     Pending edits are never silently dropped: their save will hit 409 and show the modal. */
  async function refreshIfClean(force) {
    if (!currentUser || !state || saving || dirty || activeModal || refreshInFlight) return;
    if (!force && Date.now() - lastRefreshAt < 600) return;
    refreshInFlight = true;
    const gen = sessionGen;
    try {
      const res = await fetch('/api/state', { headers: { Accept: 'application/json' }, cache: 'no-store' });
      if (gen !== sessionGen) return;
      if (res.status === 401) { endSession('Session expired — sign in again.'); return; }
      if (!res.ok) return;
      const data = await res.json();
      if (gen !== sessionGen || !state || saving || dirty || activeModal) return;
      if (data && typeof data.revision === 'string' && data.revision !== revision) {
        applyServerSnapshot(data);
        render();
        setSaveStatus('refreshed ' + saveTimeText(), false);
      }
    } catch (err) { /* offline: keep the current view */ }
    finally {
      if (gen === sessionGen) refreshInFlight = false;
      lastRefreshAt = Date.now();
    }
  }

  /* One-time import of data left in this browser by the old localStorage-only version.
     The server marks the first admin account on a brand-new/empty store with legacyImport;
     old keys are removed after the CSV save succeeds. */
  function readLegacyBrowserData() {
    try {
      const raw = window.localStorage.getItem(LEGACY_KEYS.state);
      const legacyTheme = window.localStorage.getItem(LEGACY_KEYS.theme);
      const legacyMode = window.localStorage.getItem(LEGACY_KEYS.mode);
      if (!raw && !legacyTheme && !legacyMode) return null;
      let legacyState = null;
      if (raw) {
        try { legacyState = H.sanitizeState(JSON.parse(raw)); } catch (err) { legacyState = null; }
      }
      return {
        state: legacyState,
        theme: THEMES.indexOf(legacyTheme) !== -1 ? legacyTheme : null,
        mode: MODES.indexOf(legacyMode) !== -1 ? legacyMode : null
      };
    } catch (err) {
      return null;
    }
  }

  function clearLegacyBrowserData() {
    try {
      window.localStorage.removeItem(LEGACY_KEYS.state);
      window.localStorage.removeItem(LEGACY_KEYS.theme);
      window.localStorage.removeItem(LEGACY_KEYS.mode);
    } catch (err) { /* nothing else we can do */ }
  }

  async function migrateLegacyIfNeeded(data) {
    if (!data.legacyImport) return data;
    const legacy = readLegacyBrowserData();
    if (!legacy) return data;
    const nextState = legacy.state || H.sanitizeState(data.state);
    const nextSettings = sanitizeSettings(Object.assign({}, data.settings, {
      theme: legacy.theme || (data.settings && data.settings.theme),
      mode: legacy.mode || (data.settings && data.settings.mode)
    }), data.settings);
    setSaveStatus('moving browser data into CSV files…', false);
    try {
      const res = await fetch('/api/state', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
        body: JSON.stringify({ state: nextState, settings: nextSettings, baseRevision: data.revision, asOf: H.dateKey(today) })
      });
      if (!res.ok) return data;
      const saved = await res.json();
      clearLegacyBrowserData();
      return saved;
    } catch (err) {
      return data;
    }
  }

  /* ---------- preferences ---------- */

  function applyTheme() {
    const root = document.documentElement;
    root.setAttribute('data-theme', settings.theme);
    root.setAttribute('data-mode', settings.mode);
    const select = $('theme-select');
    if (select) select.value = settings.theme;
    const buttons = document.querySelectorAll('.mode-seg button');
    for (let i = 0; i < buttons.length; i++) {
      buttons[i].setAttribute('aria-pressed', String(buttons[i].dataset.mode === settings.mode));
    }
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) {
      const bg = window.getComputedStyle(root).getPropertyValue('--bg').trim();
      if (bg) meta.setAttribute('content', bg);
    }
  }

  function setTheme(next) {
    if (!state || THEMES.indexOf(next) === -1) return;
    settings = Object.assign({}, settings, { theme: next });
    applyTheme();
    persist();
  }

  function setMode(next) {
    if (!state || MODES.indexOf(next) === -1) return;
    settings = Object.assign({}, settings, { mode: next });
    applyTheme();
    persist();
  }

  /* ---------- focus survives full re-renders ---------- */

  function captureFocus() {
    const el = document.activeElement;
    return el && el.dataset && el.dataset.focus ? el.dataset.focus : null;
  }

  function findFocus(key) {
    if (!key) return null;
    const nodes = document.querySelectorAll('[data-focus]');
    for (let i = 0; i < nodes.length; i++) {
      if (nodes[i].dataset.focus === key) return nodes[i];
    }
    return null;
  }

  function restoreFocus(key) {
    if (!key) return false;
    let node = findFocus(key);
    // If + hit the target and disabled itself, hand focus to − (and vice versa).
    if (node && node.disabled) {
      const altKey = key.endsWith(':inc') ? key.replace(/:inc$/, ':dec') : (key.endsWith(':dec') ? key.replace(/:dec$/, ':inc') : '');
      node = altKey ? findFocus(altKey) : null;
    }
    if (node && !node.disabled && node.getClientRects().length) { node.focus({ preventScroll: true }); return true; }
    return false;
  }

  /* ---------- clock + date ---------- */

  function updateClock() {
    $('date-title').textContent = now.toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric' });
  }

  function tick() {
    now = new Date();
    const nextToday = H.today(now);
    const changed = H.dateKey(nextToday) !== H.dateKey(today);
    updateClock();
    if (!changed || !state) return;
    // Keep the calendar on "today's" month only if it was already showing it.
    if (viewMonth.year === today.getFullYear() && viewMonth.month === today.getMonth()) {
      viewMonth = { year: nextToday.getFullYear(), month: nextToday.getMonth() };
    }
    today = nextToday;
    persist(); // refresh streaks.csv as_of for the new day
    render();
  }

  /* ---------- copy tied to the habit count ---------- */

  function renderCopy() {
    const key = todayKey();
    const active = H.activeHabitsOn(state.habits, key);
    const total = state.habits.length;
    if (total === 0) {
      $('tagline').textContent = 'No habits yet. Add one to start a streak.';
      $('streak-rule-foot').textContent = 'add a habit to begin';
    } else if (active.length === 0) {
      $('tagline').textContent = 'No active habits. Restore an archived habit or add a new one.';
      $('streak-rule-foot').textContent = 'no active habits';
    } else if (active.length === 1) {
      $('tagline').textContent = '1 active habit. Complete what is due each day to keep the streak alive.';
      $('streak-rule-foot').textContent = '1 habit = streak day';
    } else {
      $('tagline').textContent = active.length + ' active habits. Complete what is due each day to keep the streak alive.';
      $('streak-rule-foot').textContent = 'all due = streak day';
    }
  }

  /* ---------- summary strip ---------- */

  function renderStats() {
    const list = state.habits;
    const active = H.activeHabitsOn(list, todayKey());
    const key = H.dateKey(today);
    const summary = H.daySummary(list, state.log, key, state.pauses);
    const done = summary.doneCount;
    const required = summary.requiredCount;
    const streak = H.overallStreak(list, state.log, today, state.pauses);
    const best = H.bestOverallStreak(list, state.log, state.pauses);
    const lifetime = H.lifetimeStats(list, state.log, trackingStartDate(), today, state.pauses);
    const pct = required ? Math.round((done / required) * 100) : 0;

    const sparks = [];
    for (let i = 13; i >= 0; i--) {
      const d = H.addDays(today, -i);
      const dk = H.dateKey(d);
      const s = H.daySummary(list, state.log, dk, state.pauses);
      let h, cls, tip;
      if (s.ratio === null) {
        h = 8; cls = 'neutral';
        tip = dk + ': rest day (nothing required)';
      } else {
        h = Math.round(8 + s.ratio * 92);
        cls = s.complete ? 'full' : (s.doneCount > 0 ? 'part' : '');
        tip = dk + ': ' + s.doneCount + '/' + s.requiredCount + ' required habits done';
      }
      sparks.push('<span class="' + cls + '" style="height:' + h + '%" title="' + esc(tip) + '"></span>');
    }

    let streakFoot;
    if (active.length === 0) streakFoot = list.length === 0 ? 'add a habit to start tracking' : 'no active habits';
    else if (required === 0) streakFoot = 'rest day · streak stays intact';
    else if (done === required) streakFoot = 'all ' + required + ' due in today · keep it alive';
    else if (streak > 0) streakFoot = 'today still open';
    else streakFoot = required === 1 ? 'one complete day starts it' : 'all ' + required + ' due in a day starts it';

    let todayFoot;
    if (required === 0) {
      todayFoot = active.length === 0 ? (list.length === 0 ? '<b>add</b> a habit to begin' : 'rest day — nothing due') : '<b>rest day</b> — nothing due today';
    } else if (done === required) {
      todayFoot = '<b>clean sweep</b> — all ' + required + ' done';
    } else {
      todayFoot = '<b>' + (required - done) + '</b> remaining today';
    }

    $('stats').innerHTML =
      '<div class="stat">' +
        '<p class="stat-label"><span>01</span> today</p>' +
        '<div class="stat-top"><div class="stat-value">' + done + '<small>/ ' + required + ' ' + plural(required, 'habit', 'habits') + '</small></div></div>' +
        '<div class="bar" role="progressbar" aria-label="Today\'s required habits complete" aria-valuemin="0" aria-valuemax="' + required + '" aria-valuenow="' + done + '"><i style="width:' + pct + '%"></i></div>' +
        '<p class="stat-foot">' + todayFoot + '</p>' +
      '</div>' +
      '<div class="stat">' +
        '<p class="stat-label"><span>02</span> current streak</p>' +
        '<div class="stat-top">' +
          '<div class="stat-value">' + streak + '<small>' + (streak === 1 ? 'day' : 'days') + '</small></div>' +
          '<div class="spark" role="img" aria-label="Completion over the last 14 days">' + sparks.join('') + '</div>' +
        '</div>' +
        '<p class="stat-foot">' + streakFoot + '</p>' +
      '</div>' +
      '<div class="stat">' +
        '<p class="stat-label"><span>03</span> best streak</p>' +
        '<div class="stat-top"><div class="stat-value">' + best + '<small>' + (best === 1 ? 'day' : 'days') + '</small></div></div>' +
        '<p class="stat-foot">personal record</p>' +
      '</div>' +
      '<div class="stat">' +
        '<p class="stat-label"><span>04</span> consistency</p>' +
        '<div class="stat-top"><div class="stat-value">' + pctText(lifetime.rate) + '</div></div>' +
        '<p class="stat-foot"><b>' + lifetime.totalDone + '</b> / ' + lifetime.possible + ' required kept · ' + lifetime.days + ' ' + (lifetime.days === 1 ? 'day' : 'days') + '</p>' +
      '</div>';
  }

  /* ---------- today's habits ---------- */

  function renderHabits() {
    const list = state.habits;
    const key = todayKey();
    const active = H.activeHabitsOn(list, key);
    const summary = H.daySummary(list, state.log, key, state.pauses);
    const requiredIds = summary.requiredIds;
    const required = summary.requiredCount;
    const doneCount = summary.doneCount;

    $('today-tag').textContent = list.length === 0
      ? 'no habits'
      : (required === 0 ? 'rest day' : doneCount + ' / ' + required + ' done');
    $('manage-habits').hidden = list.length === 0;
    $('open-day').hidden = false;

    const note = state.notes && state.notes[key];
    const noteEl = $('today-note');
    if (note) {
      noteEl.hidden = false;
      noteEl.innerHTML = '<span>note</span><p>' + esc(note) + '</p>';
    } else {
      noteEl.hidden = true;
      noteEl.innerHTML = '';
    }

    if (active.length === 0) {
      if (list.length === 0) {
        $('habit-list').innerHTML =
          '<li class="habit-empty">' +
            '<p>// no habits yet — add one to start a streak</p>' +
            '<button class="btn btn-primary" type="button" data-action="add-first"><span>Add a habit</span><span aria-hidden="true">+</span></button>' +
          '</li>';
      } else {
        $('habit-list').innerHTML =
          '<li class="habit-empty">' +
            '<p>// no active habits today — restore an archived habit or add a new one</p>' +
            '<button class="btn" type="button" data-action="manage"><span>Manage habits</span><span aria-hidden="true">&rarr;</span></button>' +
          '</li>';
      }
      return;
    }

    $('habit-list').innerHTML = active.map(function (h) {
      const id = esc(h.id);
      const name = esc(h.name);
      const streak = H.habitStreak(list, state.log, h.id, today, state.pauses);
      const unitText = h.unit ? ' ' + esc(h.unit) : '';

      if (requiredIds.indexOf(h.id) === -1) {
        const paused = H.isHabitPaused(state.pauses, h.id, key);
        const offLabel = paused ? 'paused' : 'off-day';
        return (
          '<li class="habit is-off" style="--habit:' + habitColor(h) + '">' +
            '<div class="habit-main">' +
              '<div class="habit-line">' +
                '<span class="habit-swatch" aria-hidden="true"></span>' +
                '<span class="habit-name">' + name + '</span>' +
                '<span class="habit-off-tag">' + offLabel + '</span>' +
                '<span class="habit-streak' + (streak > 0 ? ' is-hot' : '') + '" title="Consecutive required days at target">' + streak + 'd streak</span>' +
              '</div>' +
              '<div class="habit-meta">' + esc(h.note) + '</div>' +
            '</div>' +
          '</li>'
        );
      }

      const val = H.valueOn(list, state.log, key, h.id);
      const done = val >= h.target;
      const numeric = h.target > 1;
      const pct = Math.round((val / h.target) * 100);
      const checkLabel = (done ? 'Mark ' + h.name + ' not done for today' : 'Mark ' + h.name + ' done for today');

      let stepper = '';
      if (numeric) {
        stepper =
          '<div class="stepper">' +
            '<button class="step-btn" type="button" data-action="dec" data-habit="' + id + '" data-focus="habit:' + id + ':dec" aria-label="Subtract ' + h.step + (h.unit ? ' ' + esc(h.unit) : '') + ' from ' + name + '"' + (val <= 0 ? ' disabled' : '') + '>&minus;</button>' +
            '<span class="habit-value"><b>' + fmt(val) + '</b> / ' + fmt(h.target) + unitText + '</span>' +
            '<button class="step-btn" type="button" data-action="inc" data-habit="' + id + '" data-focus="habit:' + id + ':inc" aria-label="Add ' + h.step + (h.unit ? ' ' + esc(h.unit) : '') + ' to ' + name + '"' + (val >= h.target ? ' disabled' : '') + '>+</button>' +
          '</div>';
      }

      const progress = numeric
        ? '<div class="habit-progress" role="progressbar" aria-label="' + name + ' progress today" aria-valuemin="0" aria-valuemax="' + h.target + '" aria-valuenow="' + val + '" aria-valuetext="' + fmt(val) + ' of ' + fmt(h.target) + unitText + '"><i style="width:' + pct + '%"></i></div>'
        : '';

      return (
        '<li class="habit' + (done ? ' is-done' : '') + '" style="--habit:' + habitColor(h) + '">' +
          '<button class="check" type="button" data-action="toggle" data-habit="' + id + '" data-focus="habit:' + id + ':toggle" aria-pressed="' + done + '" aria-label="' + esc(checkLabel) + '">' +
            '<svg aria-hidden="true"><use href="#i-check"/></svg>' +
          '</button>' +
          '<div class="habit-main">' +
            '<div class="habit-line">' +
              '<span class="habit-swatch" aria-hidden="true"></span>' +
              '<span class="habit-name">' + name + '</span>' +
              '<span class="habit-streak' + (streak > 0 ? ' is-hot' : '') + '" title="Consecutive required days at target">' + streak + 'd streak</span>' +
              '<button class="habit-del" type="button" data-action="delete" data-habit="' + id + '" data-focus="habit:' + id + ':delete" aria-label="Remove habit: ' + name + '" title="Remove habit">&times;</button>' +
            '</div>' +
            '<div class="habit-meta">' + esc(h.note) + '</div>' +
            progress +
          '</div>' +
          stepper +
        '</li>'
      );
    }).join('');
  }

  /* ---------- custom in-page modal layer ----------
     No window.confirm/alert/prompt and no native <dialog>: every overlay lives in
     #modal-root, with our own backdrop, Esc handling, focus trap and focus return. */

  function modalFocusable(panel) {
    return Array.prototype.filter.call(
      panel.querySelectorAll('button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])'),
      function (el) { return el.getClientRects().length > 0; }
    );
  }

  function openModal(id, returnFocus, focusEl) {
    const root = $('modal-root');
    if (!root || !$(id)) return;
    const panels = root.querySelectorAll('.modal-panel');
    for (let i = 0; i < panels.length; i++) panels[i].hidden = true;
    const panel = $(id);
    activeModal = id;
    modalReturnFocus = returnFocus || document.activeElement;
    modalReturnFocusKey = modalReturnFocus && modalReturnFocus.dataset ? (modalReturnFocus.dataset.focus || null) : null;
    root.hidden = false;
    panel.hidden = false;
    document.body.classList.add('modal-open');
    const target = focusEl || modalFocusable(panel)[0] || panel;
    if (target && target.focus) {
      if (!/^(INPUT|BUTTON|SELECT|TEXTAREA|A)$/.test(target.tagName) && !target.hasAttribute('tabindex')) target.setAttribute('tabindex', '-1');
      target.focus({ preventScroll: true });
    }
  }

  function closeModal() {
    if (!activeModal) return;
    const panel = $(activeModal);
    if (panel) panel.hidden = true;
    activeModal = null;
    $('modal-root').hidden = true;
    document.body.classList.remove('modal-open');
    let target = modalReturnFocus;
    const key = modalReturnFocusKey;
    modalReturnFocus = null;
    modalReturnFocusKey = null;
    if ((!target || !document.contains(target) || target.disabled) && key) target = findFocus(key);
    if (target && document.contains(target) && !target.disabled && target.getClientRects().length) target.focus({ preventScroll: true });
  }

  function dismissTopModal() {
    if (!activeModal) return;
    if (activeModal === 'confirm-modal') settleConfirm(false);
    else if (activeModal === 'conflict-modal') settleConflict('server');
    else if (activeModal === 'habit-modal') closeHabitDialog();
    else if (activeModal === 'day-modal') closeDayModal();
    else closeModal();
  }

  function onModalKeydown(event) {
    if (!activeModal) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      dismissTopModal();
      return;
    }
    if (event.key !== 'Tab') return;
    const panel = $(activeModal);
    if (!panel) return;
    const items = modalFocusable(panel);
    if (!items.length) { event.preventDefault(); return; }
    const first = items[0];
    const last = items[items.length - 1];
    const current = document.activeElement;
    if (event.shiftKey) {
      if (current === first || !panel.contains(current)) { event.preventDefault(); last.focus(); }
    } else if (current === last || !panel.contains(current)) {
      event.preventDefault(); first.focus();
    }
  }

  function initModalLayer() {
    $('modal-backdrop').addEventListener('click', function () { dismissTopModal(); });
    document.addEventListener('keydown', onModalKeydown);
  }

  /* ---------- confirmation modal ---------- */

  function askConfirm(options, returnFocus) {
    $('confirm-title').textContent = options.title || 'Are you sure?';
    $('confirm-message').textContent = options.message || '';
    $('confirm-ok').textContent = options.confirmLabel || 'confirm';
    $('confirm-cancel').textContent = options.cancelLabel || 'cancel';
    return new Promise(function (resolve) {
      confirmResolver = resolve;
      openModal('confirm-modal', returnFocus, $('confirm-cancel'));
    });
  }

  function settleConfirm(value) {
    const resolve = confirmResolver;
    confirmResolver = null;
    if (activeModal === 'confirm-modal') closeModal();
    if (resolve) resolve(value);
  }

  function initConfirmDialog() {
    $('confirm-ok').addEventListener('click', function () { settleConfirm(true); });
    $('confirm-cancel').addEventListener('click', function () { settleConfirm(false); });
  }

  /* ---------- conflict modal ---------- */

  function showConflict(latest, message) {
    $('conflict-message').textContent = message || 'Another tab or device saved changes on the server. Choose which version to keep.';
    return new Promise(function (resolve) {
      conflictResolver = resolve;
      openModal('conflict-modal', $('account-btn'), $('conflict-server'));
    });
  }

  function settleConflict(choice) {
    const resolve = conflictResolver;
    conflictResolver = null;
    if (activeModal === 'conflict-modal') closeModal();
    if (resolve) resolve(choice === 'mine' ? 'mine' : 'server');
  }

  function initConflictDialog() {
    $('conflict-server').addEventListener('click', function () { settleConflict('server'); });
    $('conflict-mine').addEventListener('click', function () { settleConflict('mine'); });
  }

  /* ---------- today's habit actions ---------- */

  async function onHabitClick(event) {
    if (!state) return;
    const btn = event.target.closest('button[data-action]');
    if (!btn) return;
    const action = btn.dataset.action;
    if (action === 'add-first') { openHabitDialog(null, false, $('add-habit')); return; }
    if (action === 'manage') { openManageModal(); return; }
    const habit = H.getHabit(state.habits, btn.dataset.habit);
    if (!habit) return;

    if (action === 'delete') {
      const id = habit.id;
      const name = habit.name;
      const confirmed = await askConfirm({
        title: 'Remove "' + name + '"?',
        message: 'Its logged history will be deleted too. Days that were perfect without it will be recalculated. Prefer archive if you want to keep the history.',
        confirmLabel: 'remove habit',
        cancelLabel: 'keep it'
      }, btn);
      if (!confirmed) return;
      if (!H.getHabit(state.habits, id)) return;
      state = H.removeHabit(state, id);
      persist();
      render();
      const first = $('habit-list').querySelector('.habit .check');
      if (first) first.focus({ preventScroll: true });
      else $('add-habit').focus({ preventScroll: true });
      return;
    }

    const key = todayKey();
    const cur = H.valueOn(state.habits, state.log, key, habit.id);
    let next = cur;
    if (action === 'toggle') next = cur >= habit.target ? 0 : habit.target;
    else if (action === 'inc') next = Math.min(habit.target, cur + habit.step);
    else if (action === 'dec') next = Math.max(0, cur - habit.step);
    else return;
    if (next === cur) return;
    state = H.withHabitValue(state, key, habit.id, next);
    persist();
    render();
  }

  /* ---------- add / edit habit dialog ---------- */

  function showHabitError(message) {
    const el = $('habit-form-error');
    el.textContent = message;
    el.hidden = false;
  }

  function hideHabitError() {
    const el = $('habit-form-error');
    el.hidden = true;
    el.textContent = '';
  }

  function setFormColor(color) {
    const form = $('habit-form');
    const radios = form.querySelectorAll('input[name="habit-color"]');
    let matched = false;
    for (let i = 0; i < radios.length; i++) {
      radios[i].checked = radios[i].value.toLowerCase() === String(color || '').toLowerCase();
      if (radios[i].checked) matched = true;
    }
    const custom = $('habit-color-custom');
    const wrap = $('habit-color-custom-wrap');
    if (matched) {
      wrap.classList.remove('is-active');
    } else {
      custom.value = H.isHexColor(color) ? color.toLowerCase() : '#7aa2f7';
      wrap.classList.add('is-active');
    }
  }

  function setFormDays(days) {
    const mask = H.habitDays({ days: days });
    const boxes = $('habit-days').querySelectorAll('input[name="habit-days"]');
    for (let i = 0; i < boxes.length; i++) boxes[i].checked = mask[i] === '1';
  }

  function openHabitDialog(habit, fromManage, returnFocus) {
    if (!state) return;
    const form = $('habit-form');
    form.reset();
    hideHabitError();
    habitEditingId = habit ? habit.id : null;
    habitFromManage = !!fromManage;

    if (habit) {
      $('habit-modal-kicker').textContent = 'edit';
      $('habit-dialog-title').textContent = 'Edit habit';
      $('habit-modal-sub').textContent = 'Changes apply to this habit everywhere. Start date and history stay intact.';
      $('habit-submit-label').textContent = 'Save changes';
      $('habit-name').value = habit.name;
      $('habit-target').value = habit.target;
      $('habit-step').value = habit.step;
      $('habit-unit').value = habit.unit || '';
      $('habit-start').value = habit.startDate || todayKey();
      setFormColor(habit.color);
      setFormDays(habit.days);
      openModal('habit-modal', returnFocus || $('manage-habits'), $('habit-name'));
    } else {
      $('habit-modal-kicker').textContent = 'new';
      $('habit-dialog-title').textContent = 'Add a habit';
      $('habit-modal-sub').textContent = 'One daily target. It joins today, streaks, insights and the calendar right away.';
      $('habit-submit-label').textContent = 'Add habit';
      $('habit-start').value = todayKey();
      $('habit-color-custom').value = '#7aa2f7';
      $('habit-color-custom-wrap').classList.remove('is-active');
      setFormDays(H.DEFAULT_DAYS);
      openModal('habit-modal', returnFocus || $('add-habit'), $('habit-name'));
    }
  }

  function openManageModal(focusKey) {
    if (!state) return;
    renderManageModal();
    const focusEl = (focusKey && findFocus(focusKey)) || $('manage-add');
    openModal('manage-modal', $('manage-habits'), focusEl);
  }

  function returnFromHabitModal(focusKey) {
    const fromManage = habitFromManage;
    habitEditingId = null;
    habitFromManage = false;
    if (activeModal === 'habit-modal') {
      closeModal();
      if (fromManage) openManageModal(focusKey);
    }
  }

  function closeHabitDialog() {
    const fromManage = habitFromManage;
    const id = habitEditingId;
    habitEditingId = null;
    habitFromManage = false;
    if (activeModal === 'habit-modal') {
      closeModal();
      if (fromManage) openManageModal(id ? 'manage:' + id + ':edit' : 'manage-add');
    }
  }

  function onHabitSubmit(event) {
    event.preventDefault();
    if (!state) return;
    const form = $('habit-form');
    const checked = form.querySelector('input[name="habit-color"]:checked');
    const customActive = $('habit-color-custom-wrap').classList.contains('is-active');
    const color = customActive ? $('habit-color-custom').value : (checked ? checked.value : $('habit-color-custom').value);
    const boxes = $('habit-days').querySelectorAll('input[name="habit-days"]');
    let days = '';
    for (let i = 0; i < 7; i++) days += boxes[i] && boxes[i].checked ? '1' : '0';
    const input = {
      name: $('habit-name').value,
      target: $('habit-target').value,
      step: $('habit-step').value,
      unit: $('habit-unit').value,
      color: color,
      days: days,
      startDate: $('habit-start').value
    };
    const editingId = habitEditingId;
    const result = editingId
      ? H.updateHabit(state, editingId, input)
      : H.addHabit(state, input);
    if (result.error) {
      showHabitError(result.error);
      return;
    }
    state = result.state;
    hideHabitError();
    persist();
    render();
    const fromManage = habitFromManage;
    const savedId = result.habit ? result.habit.id : editingId;
    habitEditingId = null;
    habitFromManage = false;
    if (activeModal === 'habit-modal') {
      closeModal();
      if (fromManage) openManageModal(savedId ? 'manage:' + savedId + ':edit' : 'manage-add');
    }
  }

  function initHabitDialog() {
    const form = $('habit-form');

    $('add-habit').addEventListener('click', function () { openHabitDialog(null, false, $('add-habit')); });
    $('habit-cancel').addEventListener('click', closeHabitDialog);
    form.addEventListener('submit', onHabitSubmit);
    form.addEventListener('input', function () { if (!$('habit-form-error').hidden) hideHabitError(); });

    const radios = form.querySelectorAll('input[name="habit-color"]');
    for (let i = 0; i < radios.length; i++) {
      radios[i].addEventListener('change', function () {
        if (radios[i].checked) $('habit-color-custom-wrap').classList.remove('is-active');
      });
    }
    function useCustomColor() {
      for (let i = 0; i < radios.length; i++) radios[i].checked = false;
      $('habit-color-custom-wrap').classList.add('is-active');
      hideHabitError();
    }
    const custom = $('habit-color-custom');
    custom.addEventListener('input', useCustomColor);
    custom.addEventListener('change', useCustomColor);
  }

  /* ---------- manage habits modal ---------- */

  function showManageError(message) {
    const el = $('manage-error');
    el.textContent = message || '';
    el.hidden = !message;
  }

  function manageHabitMeta(h) {
    const parts = [H.autoNote(h.target, h.unit)];
    parts.push(scheduleLabel(h.days));
    if (h.startDate) parts.push('started ' + h.startDate);
    const archived = H.habitArchivedOn(h);
    if (archived) parts.push('archived ' + archived);
    return parts.join(' · ');
  }

  function manageRowHtml(h, index, group, total, isArchived) {
    const id = esc(h.id);
    const name = esc(h.name);
    const streak = H.habitStreak(state.habits, state.log, h.id, today, state.pauses);
    const upDisabled = index === 0 ? ' disabled' : '';
    const downDisabled = index === total - 1 ? ' disabled' : '';
    const actions =
      '<button class="order-btn" type="button" data-action="order-up" data-habit="' + id + '" data-focus="manage:' + id + ':up" aria-label="Move ' + name + ' up" title="Move up"' + upDisabled + '>&uarr;</button>' +
      '<button class="order-btn" type="button" data-action="order-down" data-habit="' + id + '" data-focus="manage:' + id + ':down" aria-label="Move ' + name + ' down" title="Move down"' + downDisabled + '>&darr;</button>' +
      '<button class="btn btn-sm" type="button" data-action="edit" data-habit="' + id + '" data-focus="manage:' + id + ':edit">edit</button>' +
      (isArchived
        ? '<button class="btn btn-sm" type="button" data-action="restore" data-habit="' + id + '" data-focus="manage:' + id + ':restore">restore</button>'
        : '<button class="btn btn-sm" type="button" data-action="archive" data-habit="' + id + '" data-focus="manage:' + id + ':archive">archive</button>') +
      '<button class="btn btn-sm btn-danger" type="button" data-action="delete" data-habit="' + id + '" data-focus="manage:' + id + ':delete">delete</button>';
    return '<li class="manage-row" style="--habit:' + habitColor(h) + '">' +
      '<div class="manage-row-main">' +
        '<span class="manage-swatch" aria-hidden="true"></span>' +
        '<div class="manage-copy">' +
          '<span class="manage-name">' + name + '</span>' +
          '<span class="manage-meta">' + esc(manageHabitMeta(h)) + ' · ' + streak + 'd streak</span>' +
        '</div>' +
      '</div>' +
      '<div class="manage-actions">' + actions + '</div>' +
    '</li>';
  }

  function renderManageModal() {
    if (!state) return;
    const active = [];
    const archived = [];
    state.habits.forEach(function (h) {
      if (H.habitArchivedOn(h)) archived.push(h); else active.push(h);
    });
    $('manage-active').innerHTML = active.length
      ? active.map(function (h, i) { return manageRowHtml(h, i, 'active', active.length, false); }).join('')
      : '<li class="manage-empty">// no active habits</li>';
    $('manage-archived').innerHTML = archived.length
      ? archived.map(function (h, i) { return manageRowHtml(h, i, 'archived', archived.length, true); }).join('')
      : '<li class="manage-empty">// no archived habits</li>';
    $('manage-sub').textContent = active.length + ' active · ' + archived.length + ' archived. Archived habits stay in your history and insights.';
  }

  async function onManageClick(event) {
    if (!state) return;
    const btn = event.target.closest('button[data-action]');
    if (!btn) return;
    const action = btn.dataset.action;
    const habit = H.getHabit(state.habits, btn.dataset.habit);
    if (!habit) return;
    const id = habit.id;

    if (action === 'edit') {
      openHabitDialog(habit, true, btn);
      return;
    }
    if (action === 'order-up' || action === 'order-down') {
      const key = btn.dataset.focus;
      state = H.reorderHabit(state, id, action === 'order-up' ? -1 : 1);
      persist();
      render();
      renderManageModal();
      restoreFocus(key);
      return;
    }
    if (action === 'archive') {
      state = H.archiveHabit(state, id, todayKey());
      persist();
      render();
      renderManageModal();
      if (!restoreFocus('manage:' + id + ':restore')) $('manage-add').focus({ preventScroll: true });
      return;
    }
    if (action === 'restore') {
      state = H.restoreHabit(state, id, todayKey());
      persist();
      render();
      renderManageModal();
      restoreFocus('manage:' + id + ':archive');
      return;
    }
    if (action === 'delete') {
      const name = habit.name;
      const confirmed = await askConfirm({
        title: 'Remove "' + name + '"?',
        message: 'Its logged history will be deleted too. Days that were perfect without it will be recalculated.',
        confirmLabel: 'remove habit',
        cancelLabel: 'keep it'
      }, $('manage-habits'));
      if (!confirmed) { openManageModal('manage:' + id + ':delete'); return; }
      if (!H.getHabit(state.habits, id)) { openManageModal(); return; }
      state = H.removeHabit(state, id);
      persist();
      render();
      openManageModal();
    }
  }

  function initManageModal() {
    $('manage-habits').addEventListener('click', function () { openManageModal(); });
    $('manage-close').addEventListener('click', closeModal);
    $('manage-add').addEventListener('click', function () { openHabitDialog(null, true, $('manage-add')); });
    $('manage-active').addEventListener('click', onManageClick);
    $('manage-archived').addEventListener('click', onManageClick);
  }

  /* ---------- calendar day editor / rest days / notes ---------- */

  function formatDayTitle(key) {
    const d = H.parseKey(key);
    if (!d) return key;
    return d.toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' });
  }

  function daySummaryText(key) {
    const summary = H.daySummary(state.habits, state.log, key, state.pauses);
    if (summary.requiredCount === 0) return 'Rest day · nothing required';
    return summary.doneCount + ' of ' + summary.requiredCount + ' required done' + (summary.complete ? ' · perfect day' : '');
  }

  function renderDayHabitRow(h, key, val) {
    const id = esc(h.id);
    const name = esc(h.name);
    const numeric = h.target > 1;
    const done = val >= h.target;
    const unitText = h.unit ? ' ' + esc(h.unit) : '';
    let controls;
    if (numeric) {
      controls =
        '<div class="day-habit-controls">' +
          '<button class="step-btn" type="button" data-action="day-dec" data-habit="' + id + '" data-focus="day:' + esc(key) + ':' + id + ':dec" aria-label="Subtract ' + h.step + ' from ' + name + '"' + (val <= 0 ? ' disabled' : '') + '>&minus;</button>' +
          '<span class="day-habit-value"><b>' + fmt(val) + '</b> / ' + fmt(h.target) + unitText + '</span>' +
          '<button class="step-btn" type="button" data-action="day-inc" data-habit="' + id + '" data-focus="day:' + esc(key) + ':' + id + ':inc" aria-label="Add ' + h.step + ' to ' + name + '"' + (val >= h.target ? ' disabled' : '') + '>+</button>' +
        '</div>';
    } else {
      controls =
        '<div class="day-habit-controls">' +
          '<button class="check" type="button" data-action="day-toggle" data-habit="' + id + '" data-focus="day:' + esc(key) + ':' + id + ':toggle" aria-pressed="' + done + '" aria-label="' + (done ? 'Mark ' + name + ' not done' : 'Mark ' + name + ' done') + '">' +
            '<svg aria-hidden="true"><use href="#i-check"/></svg>' +
          '</button>' +
        '</div>';
    }
    return {
      required: true,
      html: '<div class="day-habit" style="--habit:' + habitColor(h) + '">' +
        '<div class="day-habit-main">' +
          '<div class="day-habit-line">' +
            '<span class="habit-swatch" aria-hidden="true"></span>' +
            '<span class="day-habit-name">' + name + '</span>' +
            '<span class="day-habit-tag is-required">required</span>' +
          '</div>' +
          '<div class="day-habit-meta">' + esc(h.note) + '</div>' +
        '</div>' +
        controls +
      '</div>'
    };
  }

  function renderDayModalContent(key, opts) {
    const options = opts || {};
    const active = H.activeHabitsOn(state.habits, key);
    const requiredIds = H.requiredHabitsOn(state.habits, state.pauses, key).map(function (h) { return h.id; });
    const future = key > todayKey();
    $('day-title').textContent = formatDayTitle(key);
    $('day-kicker').textContent = key === todayKey() ? 'today' : 'day';
    $('day-sub').textContent = daySummaryText(key) + (future ? ' · future days cannot be logged' : ' · click habits to backfill or edit');

    let habitsHtml;
    if (active.length === 0) {
      habitsHtml = '<p class="day-empty">// no habits existed on this day</p>';
    } else {
      habitsHtml = active.map(function (h) {
        const isReq = requiredIds.indexOf(h.id) !== -1;
        const val = H.valueOn(state.habits, state.log, key, h.id);
        if (isReq) return renderDayHabitRow(h, key, val).html;
        const paused = H.isHabitPaused(state.pauses, h.id, key);
        const offLabel = paused ? 'paused' : 'off-day';
        return '<div class="day-habit is-off" style="--habit:' + habitColor(h) + '">' +
          '<div class="day-habit-main">' +
            '<div class="day-habit-line">' +
              '<span class="habit-swatch" aria-hidden="true"></span>' +
              '<span class="day-habit-name">' + esc(h.name) + '</span>' +
              '<span class="day-habit-tag">' + offLabel + '</span>' +
            '</div>' +
            '<div class="day-habit-meta">' + esc(h.note) + ' · ' + scheduleLabel(h.days) + '</div>' +
          '</div>' +
        '</div>';
      }).join('');
    }
    $('day-habits').innerHTML = habitsHtml;

    const scope = $('rest-scope');
    const prevScope = options.scope !== undefined ? options.scope : (scope && scope.options.length ? scope.value : '*');
    const fromVal = options.from !== undefined ? options.from : key;
    const toVal = options.to !== undefined ? options.to : key;
    scope.innerHTML = '<option value="*">All habits</option>' + state.habits.map(function (h) {
      return '<option value="' + esc(h.id) + '">' + esc(h.name) + (H.habitArchivedOn(h) ? ' (archived)' : '') + '</option>';
    }).join('');
    scope.value = prevScope && Array.prototype.some.call(scope.options, function (o) { return o.value === prevScope; }) ? prevScope : '*';
    $('rest-from').value = fromVal;
    $('rest-to').value = toVal;
    updateRestHint();
  }

  function readRestForm() {
    return {
      from: $('rest-from').value,
      to: $('rest-to').value,
      scope: $('rest-scope').value || '*'
    };
  }

  function restRangeDays(from, to) {
    const a = H.parseKey(from);
    const b = H.parseKey(to);
    if (!a || !b || a.getTime() > b.getTime()) return -1;
    return Math.round((Date.UTC(b.getFullYear(), b.getMonth(), b.getDate()) - Date.UTC(a.getFullYear(), a.getMonth(), a.getDate())) / 86400000) + 1;
  }

  function updateRestHint(message, isError) {
    const hint = $('rest-hint');
    if (!hint) return;
    if (message) {
      hint.textContent = message;
      hint.classList.toggle('is-error', !!isError);
      return;
    }
    hint.classList.remove('is-error');
    const vals = readRestForm();
    const days = restRangeDays(vals.from, vals.to);
    if (days < 0) { hint.textContent = 'Choose a valid date range (from is before or equal to to).'; return; }
    if (days > H.MAX_PAUSE_RANGE_DAYS) { hint.textContent = 'Range is too long — maximum ' + H.MAX_PAUSE_RANGE_DAYS + ' days at once.'; return; }
    const scopeName = vals.scope === '*' ? 'all habits' : ((H.getHabit(state.habits, vals.scope) || {}).name || vals.scope);
    hint.textContent = days + ' ' + plural(days, 'day') + ' · ' + scopeName + ' — paused days count as neutral and stay out of streaks and consistency.';
  }

  function showRestError(message) {
    const el = $('rest-error');
    el.textContent = message || '';
    el.hidden = !message;
  }

  function refreshDayModal(focusKey) {
    if (!dayModalKey) return;
    const vals = readRestForm();
    renderDayModalContent(dayModalKey, vals);
    if (focusKey) restoreFocus(focusKey);
  }

  function openDayModal(key, returnFocus) {
    if (!state || !H.parseKey(key)) return;
    if (key > todayKey()) return;
    dayModalKey = key;
    showRestError('');
    const vals = readRestForm();
    renderDayModalContent(key, { from: key, to: key, scope: vals.scope || '*' });
    $('day-note').value = (state.notes && state.notes[key]) || '';
    const target = document.querySelector('#day-habits button:not([disabled])') || $('day-note');
    openModal('day-modal', returnFocus || $('open-day'), target);
  }

  function closeDayModal() {
    dayModalKey = null;
    if (activeModal === 'day-modal') closeModal();
  }

  function onDayHabitsClick(event) {
    if (!state || !dayModalKey) return;
    const btn = event.target.closest('button[data-action]');
    if (!btn) return;
    const key = dayModalKey;
    if (key > todayKey()) return;
    const habit = H.getHabit(state.habits, btn.dataset.habit);
    if (!habit || !H.isHabitRequiredOn(habit, state.pauses, key)) return;
    const action = btn.dataset.action;
    const cur = H.valueOn(state.habits, state.log, key, habit.id);
    let next = cur;
    if (action === 'day-toggle') next = cur >= habit.target ? 0 : habit.target;
    else if (action === 'day-inc') next = Math.min(habit.target, cur + habit.step);
    else if (action === 'day-dec') next = Math.max(0, cur - habit.step);
    else return;
    if (next === cur) return;
    state = H.withHabitValue(state, key, habit.id, next);
    persist();
    render();
    refreshDayModal(btn.dataset.focus);
  }

  function applyRestRange(enabled) {
    if (!state || !dayModalKey) return;
    const vals = readRestForm();
    const days = restRangeDays(vals.from, vals.to);
    if (days < 0) { showRestError('Choose a valid date range (from is before or equal to to).'); return; }
    if (days > H.MAX_PAUSE_RANGE_DAYS) { showRestError('Range is too long — maximum ' + H.MAX_PAUSE_RANGE_DAYS + ' days at once.'); return; }
    const next = H.setPauses(state, vals.from, vals.to, vals.scope, enabled);
    if (next === state) {
      showRestError(enabled ? 'Those days are already rest days for that scope.' : 'No rest days matched that range and scope.');
      return;
    }
    showRestError('');
    state = next;
    persist();
    render();
    refreshDayModal(null);
    updateRestHint(enabled ? 'Rest days saved.' : 'Rest days cleared.', false);
  }

  function initDayModal() {
    $('day-close').addEventListener('click', closeDayModal);
    $('day-habits').addEventListener('click', onDayHabitsClick);
    $('rest-form').addEventListener('submit', function (event) {
      event.preventDefault();
      applyRestRange(true);
    });
    $('rest-clear').addEventListener('click', function () { applyRestRange(false); });
    ['rest-from', 'rest-to', 'rest-scope'].forEach(function (id) {
      $(id).addEventListener('input', function () { showRestError(''); updateRestHint(); });
      $(id).addEventListener('change', function () { showRestError(''); updateRestHint(); });
    });
    $('day-note').addEventListener('input', function () {
      if (!state || !dayModalKey) return;
      state = H.withNote(state, dayModalKey, $('day-note').value);
      persist();
      render();
    });
  }

  /* ---------- to-dos ---------- */

  function newTodoId() {
    return 't' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
  }

  function renderTodos() {
    const open = state.todos.filter(function (t) { return !t.done; }).length;
    const done = state.todos.length - open;
    $('todo-meta').textContent = state.todos.length
      ? open + ' open' + (done ? ' · ' + done + ' done' : '')
      : '0 open';
    $('todo-clear').hidden = done === 0;
    $('todo-empty').hidden = state.todos.length > 0;
    $('todo-list').hidden = state.todos.length === 0;

    $('todo-list').innerHTML = state.todos.map(function (t) {
      const id = esc(t.id);
      const text = esc(t.text);
      return (
        '<li class="todo' + (t.done ? ' is-done' : '') + '">' +
          '<button class="check" type="button" data-todo-action="toggle" data-id="' + id + '" data-focus="todo:' + id + ':toggle" aria-pressed="' + t.done + '" aria-label="' + (t.done ? 'Mark task not done: ' : 'Mark task done: ') + text + '">' +
            '<svg aria-hidden="true"><use href="#i-check"/></svg>' +
          '</button>' +
          '<span class="todo-text">' + text + '</span>' +
          '<button class="todo-del" type="button" data-todo-action="delete" data-id="' + id + '" data-focus="todo:' + id + ':del" aria-label="Delete task: ' + text + '">&times;</button>' +
        '</li>'
      );
    }).join('');
  }

  function onTodoSubmit(event) {
    event.preventDefault();
    if (!state) return;
    const input = $('todo-input');
    const text = input.value.trim().slice(0, H.MAX_TODO_LEN);
    if (!text) { input.value = ''; return; }
    if (state.todos.length >= H.MAX_TODOS) {
      input.setCustomValidity('Limit is ' + H.MAX_TODOS + ' tasks — delete a few first.');
      input.reportValidity();
      return;
    }
    state = Object.assign({}, state, {
      todos: [{ id: newTodoId(), text: text, done: false, createdAt: Date.now() }].concat(state.todos)
    });
    input.value = '';
    input.setCustomValidity('');
    persist();
    render();
    input.focus({ preventScroll: true });
  }

  function onTodoListClick(event) {
    if (!state) return;
    const btn = event.target.closest('button[data-todo-action]');
    if (!btn) return;
    const id = btn.dataset.id;
    const action = btn.dataset.todoAction;
    if (action === 'toggle') {
      state = Object.assign({}, state, {
        todos: state.todos.map(function (t) { return t.id === id ? Object.assign({}, t, { done: !t.done }) : t; })
      });
    } else if (action === 'delete') {
      state = Object.assign({}, state, { todos: state.todos.filter(function (t) { return t.id !== id; }) });
    } else {
      return;
    }
    persist();
    render();
  }

  /* ---------- insights ---------- */

  function buildDonut(stats) {
    // The ring shows the overall kept rate (segments sum to stats.rate), split by
    // each habit's share of kept check-ins. Per-habit rates live in the legend.
    let offset = 0;
    const segments = state.habits.map(function (h) {
      const ph = stats.perHabit[h.id] || { doneDays: 0 };
      const share = stats.totalDone > 0 ? ph.doneDays / stats.totalDone : 0;
      if (share <= 0) return '';
      const seg = share * 100;
      const gap = seg >= 99.9 ? 0 : (seg > 2.5 ? 1.1 : 0);
      const dash = Math.max(0.01, seg - gap);
      const circle = '<circle class="donut-seg" style="--habit:' + habitColor(h) + '" cx="82" cy="82" r="60" pathLength="100" stroke-dasharray="' +
        dash.toFixed(2) + ' ' + (100 - dash).toFixed(2) + '" stroke-dashoffset="' + (-offset).toFixed(2) + '" transform="rotate(-90 82 82)"></circle>';
      offset += seg;
      return circle;
    }).join('');

    const label = 'Overall completion across required habit-days over ' + stats.days + ' tracked ' + plural(stats.days, 'day') + ' is ' + pctText(stats.rate) + '. Share of kept check-ins by habit: ' + state.habits.map(function (h) {
      const ph = stats.perHabit[h.id] || { doneDays: 0 };
      const share = stats.totalDone > 0 ? ph.doneDays / stats.totalDone : 0;
      return h.name + ' ' + pctText(share);
    }).join(', ');
    return '<svg viewBox="0 0 164 164" role="img" aria-label="' + esc(label) + '">' +
      '<circle class="donut-track" cx="82" cy="82" r="60"></circle>' +
      segments +
      '<circle class="donut-inner" cx="82" cy="82" r="50"></circle>' +
    '</svg>';
  }

  function trendRuns(series, field, x, y) {
    const runs = [];
    let current = [];
    series.forEach(function (p, i) {
      const v = p[field];
      if (v === null || v === undefined || !Number.isFinite(Number(v))) {
        if (current.length) { runs.push(current); current = []; }
      } else {
        current.push({ x: x(i), y: y(Number(v)) });
      }
    });
    if (current.length) runs.push(current);
    return runs;
  }

  function linePathFromRuns(runs) {
    const parts = [];
    runs.forEach(function (run) {
      if (!run.length) return;
      parts.push('M ' + run[0].x + ' ' + run[0].y + run.slice(1).map(function (pt) { return ' L ' + pt.x + ' ' + pt.y; }).join(''));
    });
    return parts.join(' ');
  }

  function areaPathFromRuns(runs, baseY) {
    const parts = [];
    runs.forEach(function (run) {
      if (!run.length) return;
      parts.push('M ' + run[0].x + ' ' + baseY + run.map(function (pt) { return ' L ' + pt.x + ' ' + pt.y; }).join('') + ' L ' + run[run.length - 1].x + ' ' + baseY + ' Z');
    });
    return parts.join(' ');
  }

  function buildTrendSvg(stats, rawWidth) {
    const W = Math.max(240, Math.round(rawWidth || 620));
    const Ht = 180;
    const L = 34;
    const R = 8;
    const T = 10;
    const B = 24;
    const plotW = W - L - R;
    const plotH = Ht - T - B;
    const baseY = T + plotH;
    const n = stats.series.length;
    const x = function (i) { return (n === 1 ? L + plotW / 2 : L + (i / (n - 1)) * plotW).toFixed(1); };
    const y = function (v) { return (T + (1 - v) * plotH).toFixed(1); };

    let grid = '';
    [0, 0.5, 1].forEach(function (t) {
      const yy = y(t);
      grid += '<line class="grid-line" x1="' + L + '" y1="' + yy + '" x2="' + (W - R) + '" y2="' + yy + '"' + (t === 0 ? '' : ' stroke-dasharray="2 4"') + '></line>';
      grid += '<text class="tick" x="' + (L - 8) + '" y="' + (Number(yy) + 3).toFixed(1) + '" text-anchor="end">' + Math.round(t * 100) + '%</text>';
    });

    const dailyRuns = trendRuns(stats.series, 'ratio', x, y);
    const rollRuns = trendRuns(stats.series, 'rolling', x, y);
    const areaPath = areaPathFromRuns(dailyRuns, baseY);
    const linePath = linePathFromRuns(dailyRuns);
    const rollPath = linePathFromRuns(rollRuns);

    const last = stats.series[n - 1];
    const lastDot = last && last.ratio !== null && last.ratio !== undefined && Number.isFinite(Number(last.ratio))
      ? '<circle class="last-dot" cx="' + x(n - 1) + '" cy="' + y(Number(last.ratio)) + '" r="3.5"></circle>'
      : '';

    const band = n > 1 ? plotW / (n - 1) : plotW;
    const hits = stats.series.map(function (p, i) {
      const cx = Number(x(i));
      const rx = Math.max(L, cx - band / 2);
      const rw = Math.min(W - R, cx + band / 2) - rx;
      const dateLabel = p.date.toLocaleDateString('en-US', { weekday: 'short', day: 'numeric', month: 'short' });
      const tip = p.required === 0
        ? dateLabel + ' · rest day (nothing required)'
        : dateLabel + ' · ' + p.done + '/' + p.required + ' required · ' + pctText(p.ratio) + ' · 7d avg ' + pctText(p.rolling);
      return '<rect class="hit" x="' + rx.toFixed(1) + '" y="' + T + '" width="' + Math.max(1, rw).toFixed(1) + '" height="' + plotH + '"><title>' + esc(tip) + '</title></rect>';
    }).join('');

    const tickCount = W < 420 ? 4 : 5;
    const seen = {};
    let xLabels = '';
    for (let k = 0; k < tickCount; k++) {
      const idx = n === 1 ? 0 : Math.round((k * (n - 1)) / (tickCount - 1));
      if (seen[idx]) continue;
      seen[idx] = true;
      const anchor = n === 1 ? 'middle' : (k === 0 && idx === 0 ? 'start' : (idx === n - 1 ? 'end' : 'middle'));
      const label = stats.series[idx].date.toLocaleDateString('en-US', { day: 'numeric', month: 'short' });
      xLabels += '<text class="tick" x="' + x(idx) + '" y="' + (Ht - 5) + '" text-anchor="' + anchor + '">' + esc(label) + '</text>';
    }

    const zeroNote = stats.totalDone === 0
      ? '<text class="zero-note" x="' + (L + plotW / 2).toFixed(1) + '" y="' + (T + plotH / 2 - 8).toFixed(1) + '" text-anchor="middle">// no check-ins in this range yet</text>'
      : '';

    const aria = 'Daily completion across ' + n + ' tracked ' + plural(n, 'day') + ': ' + pctText(stats.rate) + ' consistency over required habit-days, ' + stats.totalDone + ' check-ins kept.';

    return '<svg viewBox="0 0 ' + W + ' ' + Ht + '" width="' + W + '" height="' + Ht + '" role="img" aria-label="' + esc(aria) + '">' +
      '<defs><linearGradient id="trend-fill" x1="0" y1="0" x2="0" y2="1">' +
        '<stop offset="0%" class="trend-stop-a"></stop>' +
        '<stop offset="100%" class="trend-stop-b"></stop>' +
      '</linearGradient></defs>' +
      grid +
      (areaPath ? '<path class="area" d="' + areaPath + '"></path>' : '') +
      (linePath ? '<path class="line" d="' + linePath + '"></path>' : '') +
      (rollPath ? '<path class="avg-line" d="' + rollPath + '"></path>' : '') +
      lastDot +
      hits +
      xLabels +
      zeroNote +
    '</svg>';
  }

  function renderInsights() {
    const list = state.habits;
    const stats = H.lifetimeStats(list, state.log, trackingStartDate(), today, state.pauses);
    const daysLabel = stats.days + (stats.days === 1 ? ' day' : ' days');
    $('insights-days').textContent = daysLabel;

    const legend = list.length === 0
      ? '<li class="legend-empty">// add a habit to see per-habit rates</li>'
      : list.map(function (h) {
        const d = stats.perHabit[h.id] || { doneDays: 0, requiredDays: 0, frac: 0 };
        const archived = H.habitArchivedOn(h);
        return '<li style="--habit:' + habitColor(h) + '">' +
          '<span class="legend-swatch" aria-hidden="true"></span>' +
          '<span class="legend-name">' + esc(h.name) + (archived ? ' · archived' : '') + '</span>' +
          '<span class="legend-count" title="' + d.doneDays + ' of ' + d.requiredDays + ' required days at target">' + d.doneDays + '/' + d.requiredDays + '</span>' +
          '<span class="legend-pct">' + (d.requiredDays ? pctText(d.frac) : '—') + '</span>' +
        '</li>';
      }).join('');

    $('insights-body').innerHTML =
      '<div class="insight-top">' +
        '<div class="donut">' + buildDonut(stats) +
          '<div class="donut-center"><b>' + pctText(stats.rate) + '</b><span>required kept</span></div>' +
        '</div>' +
        '<ul class="legend" aria-label="Completion by habit across required habit-days">' + legend + '</ul>' +
      '</div>' +
      '<div class="trend">' +
        '<div class="trend-head">' +
          '<span class="trend-title">Daily completion · ' + daysLabel + ' tracked</span>' +
          '<div class="trend-legend" aria-hidden="true"><span><i></i>daily</span><span><i class="avg"></i>7-day avg</span></div>' +
        '</div>' +
        '<div class="trend-chart" id="trend-chart"></div>' +
      '</div>';

    const width = $('trend-chart').clientWidth;
    lastChartWidth = width;
    $('trend-chart').innerHTML = buildTrendSvg(stats, width);
  }

  function redrawTrend() {
    if (!state) return;
    const chart = $('trend-chart');
    if (!chart) return;
    const width = chart.clientWidth;
    if (!width || Math.abs(width - lastChartWidth) <= 1) return;
    lastChartWidth = width;
    chart.innerHTML = buildTrendSvg(H.lifetimeStats(state.habits, state.log, trackingStartDate(), today, state.pauses), width);
  }

  /* ---------- calendar ---------- */

  function renderCalendar() {
    const list = state.habits;
    const n = list.length;
    const m = H.monthData(list, state.log, viewMonth.year, viewMonth.month, today, state.pauses);
    const monthStart = new Date(viewMonth.year, viewMonth.month, 1, 12);
    const monthLabel = monthStart.toLocaleDateString('en-US', { month: 'long', year: 'numeric' });
    const weekdays = ['Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa', 'Su'];
    const jump = $('cal-jump');
    if (jump) jump.value = viewMonth.year + '-' + String(viewMonth.month + 1).padStart(2, '0');

    const summary = m.consideredDays === 0
      ? '<span class="cal-summary">upcoming</span>'
      : '<span class="cal-summary"><b>' + m.perfect + '</b> perfect · <b>' + pctText(m.rate) + '</b> kept</span>';

    const cells = m.cells.map(function (c) {
      if (!c.inMonth) {
        return '<div class="cal-cell is-out" aria-hidden="true"><span class="cal-day">' + c.day + '</span></div>';
      }
      const cls = ['cal-cell'];
      if (c.isToday) cls.push('is-today');
      if (c.isFuture) cls.push('is-future');
      if (c.perfect) cls.push('is-perfect');
      if (!c.isFuture && c.neutral) cls.push('is-neutral');
      if (!c.isFuture) cls.push('is-button');
      if (state.notes && state.notes[c.key]) cls.push('has-note');
      const dots = list.map(function (h) {
        const required = c.requiredIds.indexOf(h.id) !== -1;
        const done = c.doneIds.indexOf(h.id) !== -1;
        if (!required) return '<span class="cal-dot off"></span>';
        return '<span class="cal-dot' + (done ? ' on' : '') + '" style="--habit:' + habitColor(h) + '"></span>';
      }).join('');
      const dateLabel = new Date(viewMonth.year, viewMonth.month, c.day, 12)
        .toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric' });
      let status;
      if (c.isFuture) status = 'upcoming';
      else if (c.requiredIds.length === 0) status = 'rest day, nothing required';
      else status = c.doneIds.length + ' of ' + c.requiredIds.length + ' required habits done' + (c.perfect ? ', perfect day' : '');
      const label = dateLabel + (c.isToday ? ' (today)' : '') + ': ' + status + (state.notes && state.notes[c.key] ? ', has note' : '');
      const inner = '<span class="cal-day">' + c.day + '</span>' +
        '<span class="cal-dots" aria-hidden="true">' + dots + '</span>';
      if (c.isFuture) {
        return '<div class="' + cls.join(' ') + '" role="group" aria-label="' + esc(label) + '">' + inner + '</div>';
      }
      return '<button type="button" class="' + cls.join(' ') + '" data-cal-key="' + esc(c.key) + '" data-focus="cal:' + esc(c.key) + '" aria-label="' + esc(label) + '">' + inner + '</button>';
    }).join('');

    const legend = list.length === 0
      ? '<span class="cal-legend-empty">// no habits yet</span>'
      : list.map(function (h) {
        return '<span style="--habit:' + habitColor(h) + '"><i aria-hidden="true"></i>' + esc(h.name) + (H.habitArchivedOn(h) ? ' · archived' : '') + '</span>';
      }).join('');

    const body = $('calendar-body');
    body.className = 'calendar-body' + (n > 5 ? ' is-many' : '');
    body.innerHTML =
      '<div class="cal-top"><span class="cal-month">' + monthLabel + '</span>' + summary + '</div>' +
      '<div class="cal-weekdays" aria-hidden="true">' + weekdays.map(function (d) { return '<span>' + d + '</span>'; }).join('') + '</div>' +
      '<div class="cal-grid" role="group" aria-label="' + monthLabel + ' habit calendar">' + cells + '</div>' +
      '<div class="cal-legend" aria-label="Habit colours">' + legend + '</div>';
  }

  function shiftMonth(delta) {
    if (!state) return;
    let month = viewMonth.month + delta;
    let year = viewMonth.year;
    if (month < 0) { month = 11; year--; }
    else if (month > 11) { month = 0; year++; }
    viewMonth = { year: year, month: month };
    render();
  }

  function jumpToToday(focusTodayCell) {
    if (!state) return;
    viewMonth = { year: today.getFullYear(), month: today.getMonth() };
    render();
    if (focusTodayCell) {
      const cell = document.querySelector('#calendar-body [data-cal-key="' + todayKey() + '"]') || $('cal-today');
      if (cell) cell.focus();
    }
  }

  function focusCalendarAfterShift(prevKey) {
    const dayMatch = /-(\d{2})$/.exec(prevKey || '');
    const monthKey = viewMonth.year + '-' + String(viewMonth.month + 1).padStart(2, '0');
    if (dayMatch) {
      const same = document.querySelector('#calendar-body [data-cal-key="' + monthKey + '-' + dayMatch[1] + '"]');
      if (same) { same.focus({ preventScroll: true }); return; }
    }
    const cell = document.querySelector('#calendar-body [data-cal-key]');
    if (cell) { cell.focus({ preventScroll: true }); return; }
    const jump = $('cal-jump');
    if (jump) jump.focus({ preventScroll: true });
  }

  /* ---------- render + events ---------- */

  function render() {
    if (!state) return;
    const focusKey = captureFocus();
    updateClock();
    renderCopy();
    renderStats();
    renderHabits();
    renderTodos();
    renderInsights();
    renderCalendar();
    restoreFocus(focusKey);
  }

  /* ---------- account modal ---------- */

  function showNote(id, message, isError) {
    const el = $(id);
    if (!el) return;
    el.textContent = message || '';
    el.hidden = !message;
    el.classList.toggle('is-error', !!isError);
  }

  function updateReminderHint() {
    const hint = $('reminder-hint');
    if (!hint) return;
    const raw = ($('rem-timezone').value || '').trim();
    if (raw && !isValidTimezone(raw)) {
      hint.textContent = '"' + raw + '" is not a recognized IANA timezone — try UTC or Europe/London.';
      return;
    }
    const tz = raw || settings.timezone || 'UTC';
    const time = $('rem-time').value || settings.reminderTime || '09:00';
    let browserTz = '';
    try { browserTz = Intl.DateTimeFormat().resolvedOptions().timeZone || ''; } catch (err) { browserTz = ''; }
    let text = 'Reminders fire server-side at ' + time + ' in ' + tz + '.';
    if (browserTz && browserTz !== tz) text += ' Your browser uses ' + browserTz + '.';
    hint.textContent = text;
  }

  function renderAccountFields() {
    $('rem-timezone').value = settings.timezone;
    $('rem-time').value = settings.reminderTime;
    $('rem-type').value = settings.reminderType;
    $('rem-url').value = settings.reminderUrl;
    $('rem-enabled').checked = !!settings.reminderEnabled;
    updateReminderHint();
  }

  function loadSnapshots(keepMessage) {
    const list = $('snapshots-list');
    if (!list) return;
    if (!keepMessage) showNote('snapshots-message', '');
    list.innerHTML = '<li class="snapshot-empty">// loading snapshots…</li>';
    fetch('/api/snapshots', { headers: { Accept: 'application/json' }, cache: 'no-store' })
      .then(async function (res) {
        if (res.status === 401) { endSession('Session expired — sign in again.'); return; }
        const data = await res.json().catch(function () { return {}; });
        if (!res.ok) throw new Error(data.error || 'Could not load snapshots.');
        const snaps = Array.isArray(data.snapshots) ? data.snapshots : [];
        if (!snaps.length) {
          list.innerHTML = '<li class="snapshot-empty">// no snapshots yet — create one before risky edits</li>';
          return;
        }
        list.innerHTML = snaps.map(function (s) {
          const when = s.createdAt ? new Date(s.createdAt).toLocaleString('en-US', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : '';
          return '<li class="snapshot-row">' +
            '<div class="snapshot-meta">' +
              '<div class="snapshot-reason">' + esc(s.reason || 'snapshot') + '</div>' +
              '<div class="snapshot-date">' + esc(when) + '</div>' +
            '</div>' +
            '<button class="btn btn-sm" type="button" data-snapshot-action="restore" data-id="' + esc(s.id) + '" data-focus="snapshot:' + esc(s.id) + ':restore">restore</button>' +
          '</li>';
        }).join('');
      })
      .catch(function (err) {
        list.innerHTML = '';
        showNote('snapshots-message', err.message || 'Could not load snapshots.', true);
      });
  }

  function openAccountModal(message, isError, noteId) {
    if (!state || !currentUser) return;
    $('password-form').reset();
    showNote('password-message', '');
    showNote('reminder-message', '');
    showNote('backup-message', '');
    showNote('snapshots-message', '');
    $('account-sub').textContent = 'Signed in as ' + (currentUser.displayName || currentUser.username) + ' (@' + currentUser.username + ') · ' + currentUser.role;
    renderAccountFields();
    openModal('account-modal', $('account-btn'), $('pw-current'));
    if (message) showNote(noteId || 'backup-message', message, isError);
    loadSnapshots(!!message && noteId === 'snapshots-message');
  }

  async function onPasswordSubmit(event) {
    event.preventDefault();
    showNote('password-message', '');
    const currentPassword = $('pw-current').value;
    const newPassword = $('pw-new').value;
    const confirmPassword = $('pw-confirm').value;
    if (!currentPassword) { showNote('password-message', 'Enter your current password.', true); $('pw-current').focus(); return; }
    if (newPassword.length < 8) { showNote('password-message', 'New password must be at least 8 characters.', true); $('pw-new').focus(); return; }
    if (newPassword.length > 200) { showNote('password-message', 'New password must be 200 characters or fewer.', true); $('pw-new').focus(); return; }
    if (newPassword !== confirmPassword) { showNote('password-message', 'New passwords do not match.', true); $('pw-confirm').focus(); return; }
    const btn = $('pw-submit');
    btn.disabled = true;
    try {
      const res = await fetch('/api/auth/password', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
        body: JSON.stringify({ currentPassword: currentPassword, newPassword: newPassword })
      });
      const data = await res.json().catch(function () { return {}; });
      if (res.status === 401 && !/current password/i.test(data.error || '')) { endSession('Session expired — sign in again.'); return; }
      if (!res.ok) { showNote('password-message', data.error || 'Could not change password.', true); return; }
      $('password-form').reset();
      showNote('password-message', 'Password changed. Other devices were signed out; this browser stays signed in.');
    } catch (err) {
      showNote('password-message', 'Cannot reach server — try again.', true);
    } finally {
      btn.disabled = false;
    }
  }

  async function onLogoutAllClick() {
    const btn = $('logout-all');
    btn.disabled = true;
    showNote('password-message', '');
    try {
      const res = await fetch('/api/auth/logout-all', { method: 'POST', headers: { Accept: 'application/json' } });
      const data = await res.json().catch(function () { return {}; });
      if (res.status === 401) { endSession('Session expired — sign in again.'); return; }
      if (!res.ok) { showNote('password-message', data.error || 'Could not sign out other devices.', true); return; }
      showNote('password-message', 'Other devices were signed out. This browser stays signed in.');
    } catch (err) {
      showNote('password-message', 'Cannot reach server — try again.', true);
    } finally {
      btn.disabled = false;
    }
  }

  function onReminderSubmit(event) {
    event.preventDefault();
    showNote('reminder-message', '');
    const tzRaw = $('rem-timezone').value.trim();
    if (!isValidTimezone(tzRaw)) { showNote('reminder-message', 'Enter a valid IANA timezone, e.g. UTC or Europe/London.', true); $('rem-timezone').focus(); return; }
    const time = $('rem-time').value;
    if (!TIME_RE.test(time)) { showNote('reminder-message', 'Enter a reminder time in HH:MM format.', true); $('rem-time').focus(); return; }
    const type = $('rem-type').value === 'webhook' ? 'webhook' : 'ntfy';
    const urlRaw = $('rem-url').value.trim();
    if (urlRaw && !isValidHttpUrl(urlRaw)) { showNote('reminder-message', 'Endpoint URL must start with http:// or https://.', true); $('rem-url').focus(); return; }
    const enabled = $('rem-enabled').checked;
    if (enabled && !urlRaw) { showNote('reminder-message', 'Add an ntfy or webhook URL before enabling reminders.', true); $('rem-url').focus(); return; }
    settings = sanitizeSettings(Object.assign({}, settings, {
      timezone: tzRaw, reminderTime: time, reminderType: type, reminderUrl: urlRaw, reminderEnabled: enabled
    }), settings);
    renderAccountFields();
    persist();
    showNote('reminder-message', enabled ? 'Reminders saved. The server checks every 30 seconds and sends once per scheduled day.' : 'Reminders saved (disabled).');
  }

  async function downloadExport(url, fallbackName, label) {
    showNote('backup-message', '');
    try {
      const res = await fetch(url, { headers: { Accept: '*/*' } });
      if (res.status === 401) { endSession('Session expired — sign in again.'); return; }
      if (!res.ok) {
        const data = await res.json().catch(function () { return {}; });
        showNote('backup-message', data.error || 'Could not export data.', true);
        return;
      }
      const disposition = res.headers.get('Content-Disposition') || '';
      const match = disposition.match(/filename="([^"]+)"/);
      const filename = match ? match[1] : fallbackName;
      const blob = await res.blob();
      const objectUrl = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = objectUrl;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      window.setTimeout(function () { URL.revokeObjectURL(objectUrl); }, 1000);
      showNote('backup-message', label + ' downloaded: ' + filename);
    } catch (err) {
      showNote('backup-message', 'Cannot reach server — try again.', true);
    }
  }

  function onExportClick() {
    return downloadExport('/api/export', 'reckoner-habits-backup.json', 'JSON export');
  }

  function onExportCsvClick() {
    return downloadExport('/api/export/csv', 'reckoner-habits-csv.zip', 'CSV archive');
  }

  async function performImport(backup) {
    const result = await postRevisioned('/api/import', function () { return { backup: backup }; });
    if (result.data) {
      applyServerSnapshot(result.data);
      render();
      setSaveStatus('saved ' + saveTimeText(), false);
      openAccountModal('Backup imported. A safety snapshot of the previous state was saved.', false);
      return;
    }
    if (result.server) {
      render();
      openAccountModal('Server version loaded; import cancelled.', false);
      return;
    }
    openAccountModal(result.error || 'Could not import the backup.', true);
  }

  async function onImportFileChange(event) {
    const input = $('import-file');
    const file = input.files && input.files[0];
    if (!file) return;
    showNote('backup-message', '');
    let backup;
    try {
      const text = await file.text();
      backup = JSON.parse(text);
    } catch (err) {
      input.value = '';
      showNote('backup-message', 'That file is not valid JSON.', true);
      return;
    }
    input.value = '';
    if (!backup || typeof backup !== 'object' || backup.format !== 'reckoner-habits-backup' || backup.version !== 1 || !backup.state || typeof backup.state !== 'object' || Array.isArray(backup.state)) {
      showNote('backup-message', 'Not a valid reckoner / habits backup file.', true);
      return;
    }
    const confirmed = await askConfirm({
      title: 'Import this backup?',
      message: 'This replaces all habits, history, notes, to-dos and settings in your account. A safety snapshot of the current data is saved first.',
      confirmLabel: 'import backup',
      cancelLabel: 'cancel'
    }, $('account-btn'));
    if (!confirmed) { openAccountModal(); return; }
    await performImport(backup);
  }

  async function onSnapshotNowClick() {
    showNote('snapshots-message', '');
    const btn = $('snapshot-now');
    btn.disabled = true;
    try {
      const res = await fetch('/api/snapshots', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
        body: JSON.stringify({ reason: 'manual snapshot' })
      });
      const data = await res.json().catch(function () { return {}; });
      if (res.status === 401) { endSession('Session expired — sign in again.'); return; }
      if (!res.ok) { showNote('snapshots-message', data.error || 'Could not save snapshot.', true); return; }
      loadSnapshots(true);
      showNote('snapshots-message', 'Snapshot saved.');
    } catch (err) {
      showNote('snapshots-message', 'Cannot reach server — try again.', true);
    } finally {
      btn.disabled = false;
    }
  }

  async function onSnapshotsListClick(event) {
    const btn = event.target.closest('button[data-snapshot-action="restore"]');
    if (!btn) return;
    const id = btn.dataset.id;
    const confirmed = await askConfirm({
      title: 'Restore this snapshot?',
      message: 'This replaces your current habits, history, notes, to-dos and settings with the snapshot. A safety snapshot of the current state is saved first.',
      confirmLabel: 'restore snapshot',
      cancelLabel: 'cancel'
    }, $('account-btn'));
    if (!confirmed) { openAccountModal(); return; }
    const result = await postRevisioned('/api/snapshots/' + encodeURIComponent(id) + '/restore', function () { return {}; });
    if (result.data) {
      applyServerSnapshot(result.data);
      render();
      setSaveStatus('saved ' + saveTimeText(), false);
      openAccountModal('Snapshot restored. A safety snapshot of the previous state was saved.', false, 'snapshots-message');
      return;
    }
    if (result.server) {
      render();
      openAccountModal('Server version loaded; restore cancelled.', false, 'snapshots-message');
      return;
    }
    openAccountModal(result.error || 'Could not restore snapshot.', true, 'snapshots-message');
  }

  function initAccountModal() {
    $('account-btn').addEventListener('click', function () { openAccountModal(); });
    $('account-close').addEventListener('click', closeModal);
    $('password-form').addEventListener('submit', onPasswordSubmit);
    $('logout-all').addEventListener('click', onLogoutAllClick);
    $('reminder-form').addEventListener('submit', onReminderSubmit);
    $('rem-timezone').addEventListener('input', updateReminderHint);
    $('rem-timezone').addEventListener('change', updateReminderHint);
    $('rem-time').addEventListener('input', updateReminderHint);
    $('rem-time').addEventListener('change', updateReminderHint);
    $('export-btn').addEventListener('click', onExportClick);
    $('export-csv-btn').addEventListener('click', onExportCsvClick);
    $('import-file').addEventListener('change', onImportFileChange);
    $('snapshot-now').addEventListener('click', onSnapshotNowClick);
    $('snapshots-list').addEventListener('click', onSnapshotsListClick);
  }

  /* ---------- auth / session ---------- */

  function showAuthError(message) {
    const el = $('auth-error');
    el.textContent = message || '';
    el.hidden = !message;
  }

  function setAuthMode(next) {
    authMode = next === 'setup' ? 'setup' : 'login';
    const setup = authMode === 'setup';
    $('auth-title').textContent = setup ? 'Create the admin account' : 'Sign in';
    $('auth-sub').textContent = setup
      ? 'First run on this server. This account becomes the admin and keeps all data in /data.'
      : "Your habits, streaks and to-dos live in this server's CSV files.";
    $('auth-display-field').hidden = !setup;
    $('auth-confirm-field').hidden = !setup;
    $('auth-password').setAttribute('autocomplete', setup ? 'new-password' : 'current-password');
    $('auth-submit-label').textContent = setup ? 'Create admin account' : 'Sign in';
    $('auth-foot').textContent = setup
      ? 'You can create more users later from the Users panel.'
      : 'Accounts are created by an admin after first-time setup.';
  }

  function resetSessionState() {
    sessionGen++;
    saving = false;
    dirty = false;
    clearRetryTimer();
    state = null;
    revision = null;
    currentUser = null;
    usersList = [];
    usersPendingDelete = null;
    usersPendingReset = null;
    habitEditingId = null;
    habitFromManage = false;
    dayModalKey = null;
    conflictResolver = null;
    refreshInFlight = false;
    if (activeModal) closeModal();
    $('add-habit').disabled = true;
    $('manage-habits').hidden = true;
    $('open-day').hidden = true;
    $('today-note').hidden = true;
  }

  function endSession(message) {
    resetSessionState();
    settings = Object.assign({}, DEFAULT_SETTINGS);
    applyTheme();
    $('main').hidden = true;
    document.querySelector('.skip').hidden = true;
    $('auth-screen').hidden = false;
    $('auth-form').reset();
    setAuthMode('login');
    $('auth-submit').disabled = false;
    showAuthError(message || '');
    $('auth-username').focus({ preventScroll: true });
  }

  async function fetchInitialState() {
    const res = await fetch('/api/state', { headers: { Accept: 'application/json' }, cache: 'no-store' });
    if (!res.ok) {
      const err = new Error('HTTP ' + res.status);
      err.status = res.status;
      throw err;
    }
    return res.json();
  }

  async function loadDashboard(gen) {
    try {
      const initial = await fetchInitialState();
      if (gen !== sessionGen) return;
      const data = await migrateLegacyIfNeeded(initial);
      if (gen !== sessionGen) return;
      state = H.sanitizeState(data && data.state ? data.state : initial.state);
      settings = sanitizeSettings((data && data.settings) || initial.settings || {}, DEFAULT_SETTINGS);
      revision = data && data.revision ? data.revision : initial.revision;
      now = new Date();
      today = H.today(now);
      viewMonth = { year: today.getFullYear(), month: today.getMonth() };
      applyTheme();
      render();
      $('add-habit').disabled = false;
      setSaveStatus('saved ' + saveTimeText(), false);
      lastRefreshAt = Date.now();
      if (!intervalStarted) {
        intervalStarted = true;
        window.setInterval(tick, 15000);
      }
    } catch (err) {
      if (gen !== sessionGen) return;
      if (err && err.status === 401) { endSession('Session expired — sign in again.'); return; }
      setSaveStatus('cannot reach server — retry', true);
      window.setTimeout(function () { if (gen === sessionGen) loadDashboard(gen); }, 2000);
    }
  }

  async function startSession(user) {
    resetSessionState();
    currentUser = user;
    $('auth-screen').hidden = true;
    $('auth-error').hidden = true;
    document.querySelector('.skip').hidden = false;
    $('main').hidden = false;
    $('user-name').textContent = user.displayName || user.username;
    const roleEl = $('user-role');
    roleEl.textContent = user.role === 'admin' ? 'admin' : 'user';
    roleEl.classList.toggle('is-admin', user.role === 'admin');
    $('open-users').hidden = user.role !== 'admin';
    $('habit-list').innerHTML = '<li class="empty">// loading data from server…</li>';
    setSaveStatus('connecting…', false);
    $('add-habit').disabled = true;
    await loadDashboard(sessionGen);
  }

  async function checkAuth() {
    try {
      const res = await fetch('/api/auth', { headers: { Accept: 'application/json' }, cache: 'no-store' });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const data = await res.json();
      if (data.user) { await startSession(data.user); return; }
      $('main').hidden = true;
      document.querySelector('.skip').hidden = true;
      $('auth-screen').hidden = false;
      setAuthMode(data.needsSetup ? 'setup' : 'login');
      showAuthError('');
      $('auth-submit').disabled = false;
      $('auth-username').focus({ preventScroll: true });
    } catch (err) {
      $('main').hidden = true;
      document.querySelector('.skip').hidden = true;
      $('auth-screen').hidden = false;
      setAuthMode('login');
      $('auth-submit').disabled = true;
      showAuthError('Cannot reach server — retrying…');
      window.setTimeout(checkAuth, 2000);
    }
  }

  async function onAuthSubmit(event) {
    event.preventDefault();
    showAuthError('');
    const username = $('auth-username').value.trim().toLowerCase();
    const password = $('auth-password').value;
    if (!username) { showAuthError('Enter a username.'); $('auth-username').focus(); return; }
    if (authMode === 'setup') {
      if (password.length < 8) { showAuthError('Password must be at least 8 characters.'); $('auth-password').focus(); return; }
      if (password !== $('auth-confirm').value) { showAuthError('Passwords do not match.'); $('auth-confirm').focus(); return; }
    } else if (!password) {
      showAuthError('Enter your password.');
      $('auth-password').focus();
      return;
    }
    const btn = $('auth-submit');
    btn.disabled = true;
    try {
      const endpoint = authMode === 'setup' ? '/api/auth/setup' : '/api/auth/login';
      const payload = authMode === 'setup'
        ? { username: username, displayName: $('auth-display').value, password: password }
        : { username: username, password: password };
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
        body: JSON.stringify(payload)
      });
      const data = await res.json().catch(function () { return {}; });
      if (!res.ok) {
        showAuthError(data.error || 'Something went wrong.');
        btn.disabled = false;
        return;
      }
      $('auth-form').reset();
      btn.disabled = false;
      await startSession(data.user);
    } catch (err) {
      showAuthError('Cannot reach server — try again.');
      btn.disabled = false;
    }
  }

  async function onLogoutClick() {
    const btn = $('logout-btn');
    btn.disabled = true;
    try { await fetch('/api/auth/logout', { method: 'POST', headers: { Accept: 'application/json' } }); } catch (err) { /* clear locally anyway */ }
    btn.disabled = false;
    endSession('');
  }

  /* ---------- admin: users panel ---------- */

  function showUserFormError(message) {
    const el = $('user-form-error');
    el.textContent = message || '';
    el.hidden = !message;
  }

  function showUsersError(message) {
    const el = $('users-error');
    el.textContent = message || '';
    el.hidden = !message;
  }

  function showUsersStatus(message, isError) {
    const el = $('users-status');
    if (!el) return;
    el.textContent = message || '';
    el.hidden = !message;
    el.classList.toggle('is-error', !!isError);
  }

  function roleChip(role) {
    return '<span class="role-chip' + (role === 'admin' ? ' is-admin' : '') + '">' + esc(role) + '</span>';
  }

  function renderUsersList() {
    const list = $('users-list');
    if (!usersList.length) {
      list.innerHTML = '<li class="user-row"><span class="user-row-meta">// no users found</span></li>';
      return;
    }
    const adminCount = usersList.filter(function (u) { return u.role === 'admin'; }).length;
    list.innerHTML = usersList.map(function (u) {
      const isSelf = currentUser && u.id === currentUser.id;
      const created = u.createdAt ? new Date(u.createdAt).toLocaleDateString('en-US', { day: 'numeric', month: 'short', year: 'numeric' }) : '—';
      const meta = '@' + esc(u.username) + ' · joined ' + esc(created) + (typeof u.habitCount === 'number' ? ' · ' + u.habitCount + ' habit' + (u.habitCount === 1 ? '' : 's') : '');
      let actions;
      if (isSelf) {
        actions = '<span class="user-self-note">you</span>';
      } else if (usersPendingReset === u.id) {
        actions =
          '<div class="users-password-form">' +
            '<label class="sr-only" for="reset-pw-' + esc(u.id) + '">New password for ' + esc(u.displayName || u.username) + '</label>' +
            '<input id="reset-pw-' + esc(u.id) + '" type="password" maxlength="200" autocomplete="new-password" placeholder="new password (min 8)">' +
            '<button class="btn btn-sm btn-primary" type="button" data-user-action="confirm-reset" data-user-id="' + esc(u.id) + '">set</button>' +
            '<button class="btn btn-sm" type="button" data-user-action="cancel-reset">cancel</button>' +
          '</div>';
      } else if (usersPendingDelete === u.id) {
        actions = '<button class="btn btn-sm" type="button" data-user-action="cancel-delete">keep</button>' +
          '<button class="btn btn-sm btn-danger" type="button" data-user-action="confirm-delete" data-user-id="' + esc(u.id) + '">remove forever</button>';
      } else if (u.role === 'admin' && adminCount <= 1) {
        actions = '<span class="user-self-note" title="The last admin cannot be removed">last admin</span>';
      } else {
        actions =
          '<button class="btn btn-sm" type="button" data-user-action="ask-reset" data-user-id="' + esc(u.id) + '" data-focus="user:' + esc(u.id) + ':password">password</button>' +
          '<button class="btn btn-sm btn-danger" type="button" data-user-action="ask-delete" data-user-id="' + esc(u.id) + '" data-focus="user:' + esc(u.id) + ':delete">remove</button>';
      }
      return '<li class="user-row">' +
        '<div class="user-row-main">' +
          '<div class="user-row-name">' + esc(u.displayName || u.username) + ' ' + roleChip(u.role) + '</div>' +
          '<div class="user-row-meta">' + meta + '</div>' +
        '</div>' +
        '<div class="user-row-actions">' + actions + '</div>' +
      '</li>';
    }).join('');
  }

  async function loadUsers() {
    showUsersError('');
    $('users-list').innerHTML = '<li class="user-row"><span class="user-row-meta">// loading users…</span></li>';
    try {
      const res = await fetch('/api/users', { headers: { Accept: 'application/json' }, cache: 'no-store' });
      const data = await res.json().catch(function () { return {}; });
      if (res.status === 401) { endSession('Session expired — sign in again.'); return; }
      if (!res.ok) throw new Error(data.error || 'Could not load users.');
      usersList = Array.isArray(data.users) ? data.users : [];
      usersPendingDelete = null;
      usersPendingReset = null;
      renderUsersList();
    } catch (err) {
      usersList = [];
      $('users-list').innerHTML = '';
      showUsersError(err.message || 'Could not load users.');
    }
  }

  function openUsersPanel() {
    if (!currentUser || currentUser.role !== 'admin') return;
    $('user-form').reset();
    showUserFormError('');
    showUsersError('');
    showUsersStatus('');
    usersList = [];
    usersPendingDelete = null;
    usersPendingReset = null;
    openModal('users-modal', $('open-users'), $('user-username'));
    loadUsers();
  }

  async function onUserSubmit(event) {
    event.preventDefault();
    showUserFormError('');
    showUsersStatus('');
    const btn = $('user-create-btn');
    btn.disabled = true;
    try {
      const res = await fetch('/api/users', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
        body: JSON.stringify({
          username: $('user-username').value.trim().toLowerCase(),
          displayName: $('user-display').value,
          password: $('user-password').value,
          role: $('user-role').value
        })
      });
      const data = await res.json().catch(function () { return {}; });
      if (res.status === 401) { endSession('Session expired — sign in again.'); return; }
      if (!res.ok) { showUserFormError(data.error || 'Could not create user.'); return; }
      $('user-form').reset();
      await loadUsers();
      showUsersStatus('User created.');
      $('user-username').focus({ preventScroll: true });
    } catch (err) {
      showUserFormError('Cannot reach server — try again.');
    } finally {
      btn.disabled = false;
    }
  }

  async function deleteUser(id) {
    showUsersError('');
    showUsersStatus('');
    try {
      const res = await fetch('/api/users/' + encodeURIComponent(id), { method: 'DELETE', headers: { Accept: 'application/json' } });
      const data = await res.json().catch(function () { return {}; });
      if (res.status === 401) { endSession('Session expired — sign in again.'); return; }
      if (!res.ok) { showUsersError(data.error || 'Could not remove user.'); return; }
      usersPendingDelete = null;
      await loadUsers();
      showUsersStatus('User removed. A safety snapshot was saved in /data/snapshots/.');
    } catch (err) {
      showUsersError('Cannot reach server — try again.');
    }
  }

  async function resetUserPassword(id) {
    showUsersError('');
    showUsersStatus('');
    const input = $('reset-pw-' + id);
    const newPassword = input ? input.value : '';
    if (newPassword.length < 8) { showUsersError('New password must be at least 8 characters.'); if (input) input.focus(); return; }
    if (newPassword.length > 200) { showUsersError('New password must be 200 characters or fewer.'); if (input) input.focus(); return; }
    try {
      const res = await fetch('/api/users/' + encodeURIComponent(id) + '/password', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
        body: JSON.stringify({ newPassword: newPassword })
      });
      const data = await res.json().catch(function () { return {}; });
      if (res.status === 401) { endSession('Session expired — sign in again.'); return; }
      if (!res.ok) { showUsersError(data.error || 'Could not reset password.'); return; }
      usersPendingReset = null;
      renderUsersList();
      showUsersStatus('Password updated. That user was signed out everywhere.');
      restoreFocus('user:' + id + ':password');
    } catch (err) {
      showUsersError('Cannot reach server — try again.');
    }
  }

  function onUsersListClick(event) {
    const btn = event.target.closest('button[data-user-action]');
    if (!btn) return;
    const action = btn.dataset.userAction;
    showUsersError('');
    showUsersStatus('');
    if (action === 'ask-delete') {
      usersPendingDelete = btn.dataset.userId;
      usersPendingReset = null;
      renderUsersList();
      const confirmBtn = $('users-list').querySelector('[data-user-action="confirm-delete"]');
      if (confirmBtn) confirmBtn.focus({ preventScroll: true });
    } else if (action === 'cancel-delete') {
      usersPendingDelete = null;
      renderUsersList();
    } else if (action === 'confirm-delete') {
      deleteUser(btn.dataset.userId);
    } else if (action === 'ask-reset') {
      usersPendingReset = btn.dataset.userId;
      usersPendingDelete = null;
      renderUsersList();
      const input = $('reset-pw-' + btn.dataset.userId);
      if (input) input.focus({ preventScroll: true });
    } else if (action === 'cancel-reset') {
      const id = usersPendingReset;
      usersPendingReset = null;
      renderUsersList();
      if (id) restoreFocus('user:' + id + ':password');
    } else if (action === 'confirm-reset') {
      resetUserPassword(btn.dataset.userId);
    }
  }

  function initUsersPanel() {
    $('open-users').addEventListener('click', openUsersPanel);
    $('users-close').addEventListener('click', closeModal);
    $('user-form').addEventListener('submit', onUserSubmit);
    $('user-form').addEventListener('input', function () { if (!$('user-form-error').hidden) showUserFormError(''); });
    $('users-list').addEventListener('click', onUsersListClick);
  }

  /* ---------- keyboard shortcuts ---------- */

  function openShortcutsModal(returnFocus) {
    const target = returnFocus && returnFocus !== document.body ? returnFocus : $('shortcuts-btn');
    openModal('shortcuts-modal', target, $('shortcuts-close'));
  }

  function isTypingTarget(el) {
    if (!el || !el.tagName) return false;
    const tag = el.tagName;
    return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || el.isContentEditable === true;
  }

  function onGlobalKeydown(event) {
    if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey) return;
    if (activeModal || !state || $('main').hidden) return;
    if (isTypingTarget(event.target) || isTypingTarget(document.activeElement)) return;

    if (event.key === '?') {
      event.preventDefault();
      openShortcutsModal(document.activeElement);
      return;
    }
    if ((event.key === 'n' || event.key === 'N') && !event.shiftKey) {
      event.preventDefault();
      openHabitDialog(null, false, $('add-habit'));
      return;
    }
    if ((event.key === 't' || event.key === 'T') && !event.shiftKey) {
      event.preventDefault();
      jumpToToday(true);
      return;
    }
    if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
      const active = document.activeElement;
      if (!active || !active.closest || !active.closest('#calendar')) return;
      event.preventDefault();
      const prevKey = active.dataset && active.dataset.focus && active.dataset.focus.indexOf('cal:') === 0
        ? active.dataset.focus.slice(4)
        : '';
      shiftMonth(event.key === 'ArrowLeft' ? -1 : 1);
      focusCalendarAfterShift(prevKey);
    }
  }

  function initShortcutsModal() {
    $('shortcuts-btn').addEventListener('click', function () { openShortcutsModal($('shortcuts-btn')); });
    $('shortcuts-close').addEventListener('click', closeModal);
    document.addEventListener('keydown', onGlobalKeydown);
  }

  function bindEvents() {
    $('habit-list').addEventListener('click', onHabitClick);
    $('open-day').addEventListener('click', function () { openDayModal(todayKey(), $('open-day')); });
    $('calendar-body').addEventListener('click', function (event) {
      const cell = event.target.closest('[data-cal-key]');
      if (cell) openDayModal(cell.dataset.calKey, cell);
    });
    $('todo-form').addEventListener('submit', onTodoSubmit);
    $('todo-list').addEventListener('click', onTodoListClick);
    $('todo-input').addEventListener('input', function () { $('todo-input').setCustomValidity(''); });
    $('todo-clear').addEventListener('click', function () {
      if (!state) return;
      state = Object.assign({}, state, { todos: state.todos.filter(function (t) { return !t.done; }) });
      persist();
      render();
    });

    $('theme-select').addEventListener('change', function (event) { setTheme(event.target.value); });
    const modeButtons = document.querySelectorAll('.mode-seg button');
    for (let i = 0; i < modeButtons.length; i++) {
      modeButtons[i].addEventListener('click', function () { setMode(modeButtons[i].dataset.mode); });
    }

    initModalLayer();
    initHabitDialog();
    initConfirmDialog();
    initConflictDialog();
    initManageModal();
    initDayModal();
    initAccountModal();
    initUsersPanel();
    initShortcutsModal();

    $('auth-form').addEventListener('submit', onAuthSubmit);
    $('auth-form').addEventListener('input', function () { if (!$('auth-error').hidden) showAuthError(''); });
    $('logout-btn').addEventListener('click', onLogoutClick);

    $('cal-prev').addEventListener('click', function () { shiftMonth(-1); });
    $('cal-next').addEventListener('click', function () { shiftMonth(1); });
    $('cal-today').addEventListener('click', function () { jumpToToday(false); });
    $('cal-jump').addEventListener('change', function () {
      const match = /^(\d{4})-(0[1-9]|1[0-2])$/.exec(this.value);
      if (!match) return;
      viewMonth = { year: Number(match[1]), month: Number(match[2]) - 1 };
      render();
    });

    $('reset-all').addEventListener('click', async function () {
      if (!state) return;
      const confirmed = await askConfirm({
        title: 'Reset all data?',
        message: 'This restores the default five habits and clears all history, pauses, notes and to-dos in the server CSV files. A safety snapshot is saved first. Your theme and mode stay as they are.',
        confirmLabel: 'reset everything',
        cancelLabel: 'keep data'
      }, $('reset-all'));
      if (!confirmed) return;
      const result = await postRevisioned('/api/reset', function () { return { asOf: H.dateKey(today) }; });
      if (result.data) {
        applyServerSnapshot(result.data);
        viewMonth = { year: today.getFullYear(), month: today.getMonth() };
        render();
        setSaveStatus('saved ' + saveTimeText(), false);
      } else if (result.server) {
        viewMonth = { year: today.getFullYear(), month: today.getMonth() };
        render();
      } else {
        setSaveStatus(result.error || 'reset failed', true);
      }
    });

    window.addEventListener('focus', function () { refreshIfClean(); });
    document.addEventListener('visibilitychange', function () { if (!document.hidden) refreshIfClean(); });

    if (window.ResizeObserver) {
      let queued = false;
      const observer = new ResizeObserver(function () {
        if (queued) return;
        queued = true;
        window.requestAnimationFrame(function () { queued = false; redrawTrend(); });
      });
      observer.observe($('insights-body'));
    }
  }

  function init() {
    updateClock();
    setSaveStatus('connecting…', false);
    bindEvents();
    checkAuth();
  }

  init();
})();
