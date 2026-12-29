(function () {
  'use strict';

  const H = window.Habits;
  if (!H) return;

  const $ = function (id) { return document.getElementById(id); };
  const ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
  function esc(value) { return String(value).replace(/[&<>"']/g, function (c) { return ESC[c]; }); }
  function fmt(n) { return Number(n).toLocaleString('en-US'); }
  function pctText(ratio) { return Math.round(ratio * 100) + '%'; }

  const THEMES = ['reckoner', 'catppuccin', 'gruvbox', 'everforest', 'nord', 'mono'];
  const MODES = ['dark', 'light'];
  const LEGACY_KEYS = { state: H.STORAGE_KEY, theme: 'reckoner.theme', mode: 'reckoner.mode' };

  let now = new Date();
  let today = H.today(now);
  let state = null;
  let revision = null;
  let currentUser = null;
  let sessionGen = 0;
  let authMode = 'login';
  let viewMonth = { year: today.getFullYear(), month: today.getMonth() };
  let lastChartWidth = 0;
  let theme = 'reckoner';
  let mode = 'dark';
  let saving = false;
  let dirty = false;
  let retryTimer = null;
  let intervalStarted = false;
  let usersList = [];
  let usersPendingDelete = null;

  function habitColor(h) {
    if (H.isColorToken(h.color)) return 'var(--habit-' + h.color.slice(1) + ')';
    if (H.isHexColor(h.color)) return h.color.toLowerCase();
    return 'var(--habit-1)';
  }

  function validTheme(value, fallback) { return THEMES.indexOf(value) !== -1 ? value : fallback; }
  function validMode(value, fallback) { return MODES.indexOf(value) !== -1 ? value : fallback; }

  /* Consistency covers every calendar day the service has been in use: from the day the
     account was created (or the earliest logged day, whichever is earlier) through today. */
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
    return start;
  }

  /* ---------- server-side CSV persistence ---------- */

  function setSaveStatus(message, isError) {
    const el = $('save-status');
    if (!el) return;
    el.textContent = message;
    if (el.parentElement) el.parentElement.classList.toggle('is-error', !!isError);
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

  /* Saves are serialized so rapid clicks never race each other; every request carries
     the last known revision so a stale tab gets a 409 instead of overwriting newer data. */
  async function flush() {
    if (saving || !state) return;
    const gen = sessionGen;
    saving = true;
    while (dirty && state && gen === sessionGen) {
      dirty = false;
      const body = JSON.stringify({
        state: state,
        settings: { theme: theme, mode: mode },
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
        setSaveStatus('save failed — retrying', true);
        saving = false;
        scheduleRetry();
        return;
      }
      if (gen !== sessionGen) return;

      if (res.status === 401) { endSession('Session expired — sign in again.'); return; }

      if (res.status === 409) {
        // Another tab/device saved first. Adopt the server copy instead of clobbering it.
        try {
          const latest = await res.json();
          if (gen !== sessionGen) return;
          if (latest && latest.state) {
            state = H.sanitizeState(latest.state);
            if (latest.settings) {
              theme = validTheme(latest.settings.theme, theme);
              mode = validMode(latest.settings.mode, mode);
            }
            revision = latest.revision;
            dirty = false;
            applyTheme();
            render();
            setSaveStatus('changed elsewhere — loaded latest', true);
            saving = false;
            return;
          }
        } catch (err) { /* fall through to retry */ }
        if (gen !== sessionGen) return;
        dirty = true;
        setSaveStatus('save conflict — retrying', true);
        saving = false;
        scheduleRetry();
        return;
      }

      if (!res.ok) {
        dirty = true;
        setSaveStatus('save failed — retrying', true);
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
        setSaveStatus('save failed — retrying', true);
        saving = false;
        scheduleRetry();
        return;
      }
      setSaveStatus('saved to server', false);
    }
    if (gen !== sessionGen) return;
    saving = false;
    if (dirty) flush();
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
    const nextSettings = {
      theme: legacy.theme || data.settings.theme,
      mode: legacy.mode || data.settings.mode
    };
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
    root.setAttribute('data-theme', theme);
    root.setAttribute('data-mode', mode);
    const select = $('theme-select');
    if (select) select.value = theme;
    const buttons = document.querySelectorAll('.mode-seg button');
    for (let i = 0; i < buttons.length; i++) {
      buttons[i].setAttribute('aria-pressed', String(buttons[i].dataset.mode === mode));
    }
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) {
      const bg = window.getComputedStyle(root).getPropertyValue('--bg').trim();
      if (bg) meta.setAttribute('content', bg);
    }
  }

  function setTheme(next) {
    if (!state || THEMES.indexOf(next) === -1) return;
    theme = next;
    applyTheme();
    persist();
  }

  function setMode(next) {
    if (!state || MODES.indexOf(next) === -1) return;
    mode = next;
    applyTheme();
    persist();
  }

  /* ---------- focus survives full re-renders ---------- */

  function captureFocus() {
    const el = document.activeElement;
    return el && el.dataset && el.dataset.focus ? el.dataset.focus : null;
  }

  function findFocus(key) {
    const nodes = document.querySelectorAll('[data-focus]');
    for (let i = 0; i < nodes.length; i++) {
      if (nodes[i].dataset.focus === key) return nodes[i];
    }
    return null;
  }

  function restoreFocus(key) {
    if (!key) return;
    let node = findFocus(key);
    // If + hit the target and disabled itself, hand focus to − (and vice versa).
    if (node && node.disabled) {
      const altKey = key.endsWith(':inc') ? key.replace(/:inc$/, ':dec') : (key.endsWith(':dec') ? key.replace(/:dec$/, ':inc') : '');
      node = altKey ? findFocus(altKey) : null;
    }
    if (node && !node.disabled) node.focus({ preventScroll: true });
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
    const n = state.habits.length;
    $('tagline').textContent = n === 0
      ? 'No habits yet. Add one to start a streak.'
      : (n === 1
        ? '1 habit. Complete it to keep the streak alive.'
        : n + ' habits. All ' + n + ' keep the streak alive.');
    $('streak-rule-foot').textContent = n === 0 ? 'add a habit to begin' : (n === 1 ? '1 habit = streak day' : 'all ' + n + ' = streak day');
  }

  /* ---------- summary strip ---------- */

  function renderStats() {
    const list = state.habits;
    const n = list.length;
    const key = H.dateKey(today);
    const done = H.countDoneOn(list, state.log, key);
    const streak = H.overallStreak(list, state.log, today);
    const best = H.bestOverallStreak(list, state.log);
    const lifetime = H.lifetimeStats(list, state.log, trackingStartDate(), today);
    const pct = n ? Math.round((done / n) * 100) : 0;

    const sparks = [];
    for (let i = 13; i >= 0; i--) {
      const d = H.addDays(today, -i);
      const c = H.countDoneOn(list, state.log, H.dateKey(d));
      const h = n ? Math.round(8 + (c / n) * 92) : 8;
      const cls = (n > 0 && c === n) ? 'full' : (c > 0 ? 'part' : '');
      sparks.push('<span class="' + cls + '" style="height:' + h + '%" title="' + H.dateKey(d) + ': ' + c + '/' + n + '"></span>');
    }

    let streakFoot;
    if (n === 0) streakFoot = 'add a habit to start tracking';
    else if (done === n) streakFoot = 'all ' + n + ' in today · keep it alive';
    else if (streak > 0) streakFoot = 'today still open';
    else streakFoot = n === 1 ? 'one complete day starts it' : 'all ' + n + ' in a day starts it';

    let todayFoot;
    if (n === 0) todayFoot = '<b>add</b> a habit to begin';
    else if (done === n) todayFoot = '<b>clean sweep</b> — all ' + n + ' done';
    else todayFoot = '<b>' + (n - done) + '</b> remaining today';

    $('stats').innerHTML =
      '<div class="stat">' +
        '<p class="stat-label"><span>01</span> today</p>' +
        '<div class="stat-top"><div class="stat-value">' + done + '<small>/ ' + n + ' ' + (n === 1 ? 'habit' : 'habits') + '</small></div></div>' +
        '<div class="bar" role="progressbar" aria-label="Today\'s habits complete" aria-valuemin="0" aria-valuemax="' + n + '" aria-valuenow="' + done + '"><i style="width:' + pct + '%"></i></div>' +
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
        '<p class="stat-foot"><b>' + lifetime.totalDone + '</b> / ' + lifetime.possible + ' kept · ' + lifetime.days + ' ' + (lifetime.days === 1 ? 'day' : 'days') + '</p>' +
      '</div>';
  }

  /* ---------- today's habits ---------- */

  function renderHabits() {
    const list = state.habits;
    const n = list.length;
    const key = H.dateKey(today);
    const doneCount = H.countDoneOn(list, state.log, key);
    $('today-tag').textContent = doneCount + ' / ' + n + ' done';

    if (n === 0) {
      $('habit-list').innerHTML =
        '<li class="habit-empty">' +
          '<p>// no habits yet — add one to start a streak</p>' +
          '<button class="btn btn-primary" type="button" data-action="add-first"><span>Add a habit</span><span aria-hidden="true">+</span></button>' +
        '</li>';
      return;
    }

    $('habit-list').innerHTML = list.map(function (h) {
      const val = H.valueOn(list, state.log, key, h.id);
      const done = val >= h.target;
      const numeric = h.target > 1;
      const streak = H.habitStreak(list, state.log, h.id, today);
      const pct = Math.round((val / h.target) * 100);
      const id = esc(h.id);
      const name = esc(h.name);
      const checkLabel = (done ? 'Mark ' + h.name + ' not done for today' : 'Mark ' + h.name + ' done for today');
      const unitText = h.unit ? ' ' + esc(h.unit) : '';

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
              '<span class="habit-streak' + (streak > 0 ? ' is-hot' : '') + '" title="Consecutive days at target">' + streak + 'd streak</span>' +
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

  let activeModal = null;
  let modalReturnFocus = null;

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
    const target = modalReturnFocus;
    modalReturnFocus = null;
    if (target && document.contains(target) && !target.disabled) target.focus({ preventScroll: true });
  }

  function onModalKeydown(event) {
    if (!activeModal) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      if (activeModal === 'confirm-modal') settleConfirm(false);
      else closeModal();
      return;
    }
    if (event.key !== 'Tab') return;
    const panel = $(activeModal);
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
    $('modal-backdrop').addEventListener('click', function () {
      if (!activeModal) return;
      if (activeModal === 'confirm-modal') settleConfirm(false);
      else closeModal();
    });
    document.addEventListener('keydown', onModalKeydown);
  }

  /* ---------- confirmation modal ---------- */

  let confirmResolver = null;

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

  async function onHabitClick(event) {
    if (!state) return;
    const btn = event.target.closest('button[data-action]');
    if (!btn) return;
    const action = btn.dataset.action;
    if (action === 'add-first') { openHabitDialog(); return; }
    const habit = H.getHabit(state.habits, btn.dataset.habit);
    if (!habit) return;

    if (action === 'delete') {
      const id = habit.id;
      const name = habit.name;
      const confirmed = await askConfirm({
        title: 'Remove "' + name + '"?',
        message: 'Its logged history will be deleted too. Days that were perfect without it will be recalculated.',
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

    const key = H.dateKey(today);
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

  /* ---------- add habit dialog ---------- */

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

  function openHabitDialog() {
    if (!state) return;
    const form = $('habit-form');
    form.reset(); // name/target/step/unit back to defaults, Sky swatch checked, custom colour reset
    hideHabitError();
    $('habit-color-custom-wrap').classList.remove('is-active');
    openModal('habit-modal', $('add-habit'), $('habit-name'));
  }

  function closeHabitDialog() {
    if (activeModal === 'habit-modal') closeModal();
  }

  function onHabitSubmit(event) {
    event.preventDefault();
    if (!state) return;
    const form = $('habit-form');
    const checked = form.querySelector('input[name="habit-color"]:checked');
    const color = checked ? checked.value : $('habit-color-custom').value;
    const result = H.addHabit(state, {
      name: $('habit-name').value,
      target: $('habit-target').value,
      step: $('habit-step').value,
      unit: $('habit-unit').value,
      color: color
    });
    if (result.error) {
      showHabitError(result.error);
      return;
    }
    state = result.state;
    hideHabitError();
    persist();
    closeHabitDialog();
    render();
  }

  function initHabitDialog() {
    const form = $('habit-form');

    $('add-habit').addEventListener('click', openHabitDialog);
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
      const share = stats.totalDone > 0 ? stats.perHabit[h.id].doneDays / stats.totalDone : 0;
      if (share <= 0) return '';
      const seg = share * 100;
      const gap = seg >= 99.9 ? 0 : (seg > 2.5 ? 1.1 : 0);
      const dash = Math.max(0.01, seg - gap);
      const circle = '<circle class="donut-seg" style="--habit:' + habitColor(h) + '" cx="82" cy="82" r="60" pathLength="100" stroke-dasharray="' +
        dash.toFixed(2) + ' ' + (100 - dash).toFixed(2) + '" stroke-dashoffset="' + (-offset).toFixed(2) + '" transform="rotate(-90 82 82)"></circle>';
      offset += seg;
      return circle;
    }).join('');

    const label = 'Overall completion across ' + stats.days + ' tracked ' + (stats.days === 1 ? 'day' : 'days') + ' is ' + pctText(stats.rate) + '. Share of kept check-ins by habit: ' + state.habits.map(function (h) {
      const share = stats.totalDone > 0 ? stats.perHabit[h.id].doneDays / stats.totalDone : 0;
      return h.name + ' ' + pctText(share);
    }).join(', ');
    return '<svg viewBox="0 0 164 164" role="img" aria-label="' + esc(label) + '">' +
      '<circle class="donut-track" cx="82" cy="82" r="60"></circle>' +
      segments +
      '<circle class="donut-inner" cx="82" cy="82" r="50"></circle>' +
    '</svg>';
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
    const x = function (i) { return n === 1 ? L + plotW / 2 : L + (i / (n - 1)) * plotW; };
    const y = function (v) { return T + (1 - v) * plotH; };
    const r1 = function (v) { return v.toFixed(1); };

    let grid = '';
    [0, 0.5, 1].forEach(function (t) {
      const yy = r1(y(t));
      grid += '<line class="grid-line" x1="' + L + '" y1="' + yy + '" x2="' + (W - R) + '" y2="' + yy + '"' + (t === 0 ? '' : ' stroke-dasharray="2 4"') + '></line>';
      grid += '<text class="tick" x="' + (L - 8) + '" y="' + r1(y(t) + 3) + '" text-anchor="end">' + Math.round(t * 100) + '%</text>';
    });

    const dailyPts = stats.series.map(function (p, i) { return r1(x(i)) + ',' + r1(y(p.ratio)); });
    const rollPts = stats.series.map(function (p, i) { return r1(x(i)) + ',' + r1(y(p.rolling)); });
    const areaPath = 'M ' + r1(x(0)) + ' ' + baseY + ' L ' + dailyPts.join(' L ') + ' L ' + r1(x(n - 1)) + ' ' + baseY + ' Z';
    const linePath = 'M ' + dailyPts.join(' L ');
    const rollPath = 'M ' + rollPts.join(' L ');

    const last = stats.series[n - 1];
    const lastDot = '<circle class="last-dot" cx="' + r1(x(n - 1)) + '" cy="' + r1(y(last.ratio)) + '" r="3.5"></circle>';

    const band = n > 1 ? plotW / (n - 1) : plotW;
    const hits = stats.series.map(function (p, i) {
      const cx = x(i);
      const rx = Math.max(L, cx - band / 2);
      const rw = Math.min(W - R, cx + band / 2) - rx;
      const dateLabel = p.date.toLocaleDateString('en-US', { weekday: 'short', day: 'numeric', month: 'short' });
      const tip = dateLabel + ' · ' + p.done + '/' + state.habits.length + ' habits · ' + pctText(p.ratio) + ' · 7d avg ' + pctText(p.rolling);
      return '<rect class="hit" x="' + r1(rx) + '" y="' + T + '" width="' + r1(Math.max(1, rw)) + '" height="' + plotH + '"><title>' + esc(tip) + '</title></rect>';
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
      xLabels += '<text class="tick" x="' + r1(x(idx)) + '" y="' + (Ht - 5) + '" text-anchor="' + anchor + '">' + esc(label) + '</text>';
    }

    const zeroNote = stats.totalDone === 0
      ? '<text class="zero-note" x="' + r1(L + plotW / 2) + '" y="' + r1(T + plotH / 2 - 8) + '" text-anchor="middle">// no check-ins in this range yet</text>'
      : '';

    const aria = 'Daily completion across ' + n + ' tracked ' + (n === 1 ? 'day' : 'days') + ': ' + pctText(stats.rate) + ' consistency, ' + stats.totalDone + ' check-ins kept.';

    return '<svg viewBox="0 0 ' + W + ' ' + Ht + '" width="' + W + '" height="' + Ht + '" role="img" aria-label="' + esc(aria) + '">' +
      '<defs><linearGradient id="trend-fill" x1="0" y1="0" x2="0" y2="1">' +
        '<stop offset="0%" class="trend-stop-a"></stop>' +
        '<stop offset="100%" class="trend-stop-b"></stop>' +
      '</linearGradient></defs>' +
      grid +
      '<path class="area" d="' + areaPath + '"></path>' +
      '<path class="line" d="' + linePath + '"></path>' +
      '<path class="avg-line" d="' + rollPath + '"></path>' +
      lastDot +
      hits +
      xLabels +
      zeroNote +
    '</svg>';
  }

  function renderInsights() {
    const list = state.habits;
    const stats = H.lifetimeStats(list, state.log, trackingStartDate(), today);
    const daysLabel = stats.days + (stats.days === 1 ? ' day' : ' days');
    $('insights-days').textContent = daysLabel;

    const legend = list.length === 0
      ? '<li class="legend-empty">// add a habit to see per-habit rates</li>'
      : list.map(function (h) {
        const d = stats.perHabit[h.id];
        return '<li style="--habit:' + habitColor(h) + '">' +
          '<span class="legend-swatch" aria-hidden="true"></span>' +
          '<span class="legend-name">' + esc(h.name) + '</span>' +
          '<span class="legend-count" title="' + d.doneDays + ' of ' + stats.days + ' tracked days at target">' + d.doneDays + '/' + stats.days + '</span>' +
          '<span class="legend-pct">' + pctText(d.frac) + '</span>' +
        '</li>';
      }).join('');

    $('insights-body').innerHTML =
      '<div class="insight-top">' +
        '<div class="donut">' + buildDonut(stats) +
          '<div class="donut-center"><b>' + pctText(stats.rate) + '</b><span>kept all time</span></div>' +
        '</div>' +
        '<ul class="legend" aria-label="Completion by habit across ' + stats.days + ' tracked days">' + legend + '</ul>' +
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
    chart.innerHTML = buildTrendSvg(H.lifetimeStats(state.habits, state.log, trackingStartDate(), today), width);
  }

  /* ---------- calendar ---------- */

  function renderCalendar() {
    const list = state.habits;
    const n = list.length;
    const m = H.monthData(list, state.log, viewMonth.year, viewMonth.month, today);
    const monthStart = new Date(viewMonth.year, viewMonth.month, 1, 12);
    const monthLabel = monthStart.toLocaleDateString('en-US', { month: 'long', year: 'numeric' });
    const weekdays = ['Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa', 'Su'];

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
      const dots = list.map(function (h) {
        return c.doneIds.indexOf(h.id) !== -1
          ? '<span class="cal-dot on" style="--habit:' + habitColor(h) + '"></span>'
          : '<span class="cal-dot"></span>';
      }).join('');
      const dateLabel = new Date(viewMonth.year, viewMonth.month, c.day, 12)
        .toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric' });
      const label = dateLabel + (c.isToday ? ' (today)' : '') + ': ' + c.doneIds.length + ' of ' + n + ' habits done' + (c.perfect ? ', perfect day' : '');
      return '<div class="' + cls.join(' ') + '" role="group" aria-label="' + esc(label) + '">' +
        '<span class="cal-day">' + c.day + '</span>' +
        '<span class="cal-dots" aria-hidden="true">' + dots + '</span>' +
      '</div>';
    }).join('');

    const legend = list.length === 0
      ? '<span class="cal-legend-empty">// no habits yet</span>'
      : list.map(function (h) {
        return '<span style="--habit:' + habitColor(h) + '"><i aria-hidden="true"></i>' + esc(h.name) + '</span>';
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
    if (activeModal) closeModal();
    $('add-habit').disabled = true;
  }

  function endSession(message) {
    resetSessionState();
    theme = 'reckoner';
    mode = 'dark';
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
      const settings = (data && data.settings) || initial.settings || {};
      theme = validTheme(settings.theme, 'reckoner');
      mode = validMode(settings.mode, 'dark');
      revision = data && data.revision ? data.revision : initial.revision;
      now = new Date();
      today = H.today(now);
      viewMonth = { year: today.getFullYear(), month: today.getMonth() };
      applyTheme();
      render();
      $('add-habit').disabled = false;
      setSaveStatus('saved to server', false);
      if (!intervalStarted) {
        intervalStarted = true;
        window.setInterval(tick, 15000);
      }
    } catch (err) {
      if (gen !== sessionGen) return;
      if (err && err.status === 401) { endSession('Session expired — sign in again.'); return; }
      setSaveStatus('cannot reach server — retrying', true);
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
      if (isSelf) actions = '<span class="user-self-note">you</span>';
      else if (u.role === 'admin' && adminCount <= 1) actions = '<span class="user-self-note" title="The last admin cannot be removed">last admin</span>';
      else if (usersPendingDelete === u.id) {
        actions = '<button class="btn btn-sm" type="button" data-user-action="cancel-delete">keep</button>' +
          '<button class="btn btn-sm btn-danger" type="button" data-user-action="confirm-delete" data-user-id="' + esc(u.id) + '">remove forever</button>';
      } else {
        actions = '<button class="btn btn-sm btn-danger" type="button" data-user-action="ask-delete" data-user-id="' + esc(u.id) + '">remove</button>';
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
    usersList = [];
    usersPendingDelete = null;
    openModal('users-modal', $('open-users'), $('user-username'));
    loadUsers();
  }

  async function onUserSubmit(event) {
    event.preventDefault();
    showUserFormError('');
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
      $('user-username').focus({ preventScroll: true });
    } catch (err) {
      showUserFormError('Cannot reach server — try again.');
    } finally {
      btn.disabled = false;
    }
  }

  async function deleteUser(id) {
    showUsersError('');
    try {
      const res = await fetch('/api/users/' + encodeURIComponent(id), { method: 'DELETE', headers: { Accept: 'application/json' } });
      const data = await res.json().catch(function () { return {}; });
      if (res.status === 401) { endSession('Session expired — sign in again.'); return; }
      if (!res.ok) { showUsersError(data.error || 'Could not remove user.'); return; }
      usersPendingDelete = null;
      await loadUsers();
    } catch (err) {
      showUsersError('Cannot reach server — try again.');
    }
  }

  function onUsersListClick(event) {
    const btn = event.target.closest('button[data-user-action]');
    if (!btn) return;
    const action = btn.dataset.userAction;
    showUsersError('');
    if (action === 'ask-delete') {
      usersPendingDelete = btn.dataset.userId;
      renderUsersList();
      const confirmBtn = $('users-list').querySelector('[data-user-action="confirm-delete"]');
      if (confirmBtn) confirmBtn.focus({ preventScroll: true });
    } else if (action === 'cancel-delete') {
      usersPendingDelete = null;
      renderUsersList();
    } else if (action === 'confirm-delete') {
      deleteUser(btn.dataset.userId);
    }
  }

  function initUsersPanel() {
    $('open-users').addEventListener('click', openUsersPanel);
    $('users-close').addEventListener('click', closeModal);
    $('user-form').addEventListener('submit', onUserSubmit);
    $('user-form').addEventListener('input', function () { if (!$('user-form-error').hidden) showUserFormError(''); });
    $('users-list').addEventListener('click', onUsersListClick);
  }

  function bindEvents() {
    $('habit-list').addEventListener('click', onHabitClick);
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
    initUsersPanel();

    $('auth-form').addEventListener('submit', onAuthSubmit);
    $('auth-form').addEventListener('input', function () { if (!$('auth-error').hidden) showAuthError(''); });
    $('logout-btn').addEventListener('click', onLogoutClick);

    $('cal-prev').addEventListener('click', function () { shiftMonth(-1); });
    $('cal-next').addEventListener('click', function () { shiftMonth(1); });
    $('cal-today').addEventListener('click', function () {
      if (!state) return;
      viewMonth = { year: today.getFullYear(), month: today.getMonth() };
      render();
    });

    $('reset-all').addEventListener('click', async function () {
      if (!state) return;
      const confirmed = await askConfirm({
        title: 'Reset all data?',
        message: 'This restores the default five habits and clears all history and to-dos in the server CSV files. Your theme and mode stay as they are. This cannot be undone.',
        confirmLabel: 'reset everything',
        cancelLabel: 'keep data'
      }, $('reset-all'));
      if (!confirmed) return;
      state = H.sanitizeState(null);
      viewMonth = { year: today.getFullYear(), month: today.getMonth() };
      persist();
      render();
    });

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
