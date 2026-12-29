(function () {
  'use strict';

  const H = window.Habits;
  if (!H) return;

  const HABITS = H.HABITS;
  const BY_ID = H.BY_ID;
  const $ = function (id) { return document.getElementById(id); };
  const ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
  function esc(value) { return String(value).replace(/[&<>"']/g, function (c) { return ESC[c]; }); }
  function fmt(n) { return Number(n).toLocaleString('en-US'); }
  function pctText(ratio) { return Math.round(ratio * 100) + '%'; }

  let now = new Date();
  let today = H.today(now);
  let state;
  let storageOk = true;
  let rangeDays = 30;
  let viewMonth = { year: today.getFullYear(), month: today.getMonth() };
  let lastChartWidth = 0;

  /* ---------- storage ---------- */

  function loadState() {
    let raw = null;
    try {
      raw = window.localStorage.getItem(H.STORAGE_KEY);
    } catch (err) {
      storageOk = false;
      return H.sanitizeState(null);
    }
    if (!raw) return H.sanitizeState(null);
    try {
      return H.sanitizeState(JSON.parse(raw));
    } catch (err) {
      return H.sanitizeState(null); // corrupt JSON: start clean, persist() overwrites it
    }
  }

  function updateSaveStatus() {
    const el = $('save-status');
    if (!el) return;
    el.textContent = storageOk ? 'saved locally' : 'storage unavailable — changes last only for this tab';
    el.parentElement.classList.toggle('is-error', !storageOk);
  }

  function persist() {
    try {
      window.localStorage.setItem(H.STORAGE_KEY, JSON.stringify(state));
      storageOk = true;
    } catch (err) {
      storageOk = false;
    }
    updateSaveStatus();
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
    $('clock-time').textContent = now.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
    $('clock-date').textContent = now.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' });
    $('date-title').textContent = now.toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric' });
  }

  function tick() {
    now = new Date();
    const nextToday = H.today(now);
    const changed = H.dateKey(nextToday) !== H.dateKey(today);
    updateClock();
    if (!changed) return;
    // Keep the calendar on "today's" month only if it was already showing it.
    if (viewMonth.year === today.getFullYear() && viewMonth.month === today.getMonth()) {
      viewMonth = { year: nextToday.getFullYear(), month: nextToday.getMonth() };
    }
    today = nextToday;
    render();
  }

  /* ---------- summary strip ---------- */

  function renderStats() {
    const key = H.dateKey(today);
    const done = H.countDoneOn(state.log, key);
    const streak = H.overallStreak(state.log, today);
    const best = H.bestOverallStreak(state.log);
    const month = H.rangeStats(state.log, 30, today);
    const pct = Math.round((done / HABITS.length) * 100);

    const sparks = [];
    for (let i = 13; i >= 0; i--) {
      const d = H.addDays(today, -i);
      const c = H.countDoneOn(state.log, H.dateKey(d));
      const h = Math.round(8 + (c / HABITS.length) * 92);
      const cls = c === HABITS.length ? 'full' : (c > 0 ? 'part' : '');
      sparks.push('<span class="' + cls + '" style="height:' + h + '%" title="' + H.dateKey(d) + ': ' + c + '/5"></span>');
    }

    let streakFoot = 'all five in a day starts it';
    if (done === HABITS.length) streakFoot = 'all five in today · keep it alive';
    else if (streak > 0) streakFoot = 'today still open';

    $('stats').innerHTML =
      '<div class="stat">' +
        '<p class="stat-label"><span>01</span> today</p>' +
        '<div class="stat-top"><div class="stat-value">' + done + '<small>/ ' + HABITS.length + ' habits</small></div></div>' +
        '<div class="bar" role="progressbar" aria-label="Today\'s habits complete" aria-valuemin="0" aria-valuemax="' + HABITS.length + '" aria-valuenow="' + done + '"><i style="width:' + pct + '%"></i></div>' +
        '<p class="stat-foot">' + (done === HABITS.length ? '<b>clean sweep</b> — all five done' : '<b>' + (HABITS.length - done) + '</b> remaining today') + '</p>' +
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
        '<p class="stat-label"><span>04</span> 30-day rate</p>' +
        '<div class="stat-top"><div class="stat-value">' + pctText(month.rate) + '</div></div>' +
        '<p class="stat-foot"><b>' + month.totalDone + '</b> / ' + month.possible + ' check-ins kept</p>' +
      '</div>';
  }

  /* ---------- today's habits ---------- */

  function renderHabits() {
    const key = H.dateKey(today);
    const doneCount = H.countDoneOn(state.log, key);
    $('today-tag').textContent = doneCount + ' / ' + HABITS.length + ' done';

    $('habit-list').innerHTML = HABITS.map(function (h) {
      const val = H.valueOn(state.log, key, h.id);
      const done = val >= h.target;
      const streak = H.habitStreak(state.log, h.id, today);
      const pct = Math.round((val / h.target) * 100);
      const checkLabel = (done ? 'Mark ' + h.name + ' not done for today' : 'Mark ' + h.name + ' done for today');

      let stepper = '';
      if (!h.binary) {
        stepper =
          '<div class="stepper">' +
            '<button class="step-btn" type="button" data-action="dec" data-habit="' + h.id + '" data-focus="habit:' + h.id + ':dec" aria-label="Subtract ' + h.step + ' ' + h.unit + ' from ' + h.name + '"' + (val <= 0 ? ' disabled' : '') + '>&minus;</button>' +
            '<span class="habit-value"><b>' + fmt(val) + '</b> / ' + fmt(h.target) + ' ' + esc(h.unit) + '</span>' +
            '<button class="step-btn" type="button" data-action="inc" data-habit="' + h.id + '" data-focus="habit:' + h.id + ':inc" aria-label="Add ' + h.step + ' ' + h.unit + ' to ' + h.name + '"' + (val >= h.target ? ' disabled' : '') + '>+</button>' +
          '</div>';
      }

      const progress = h.binary ? '' :
        '<div class="habit-progress" role="progressbar" aria-label="' + esc(h.name) + ' progress today" aria-valuemin="0" aria-valuemax="' + h.target + '" aria-valuenow="' + val + '" aria-valuetext="' + fmt(val) + ' of ' + fmt(h.target) + ' ' + esc(h.unit) + '"><i style="width:' + pct + '%"></i></div>';

      return (
        '<li class="habit' + (done ? ' is-done' : '') + '" style="--habit:' + h.color + '">' +
          '<button class="check" type="button" data-action="toggle" data-habit="' + h.id + '" data-focus="habit:' + h.id + ':toggle" aria-pressed="' + done + '" aria-label="' + esc(checkLabel) + '">' +
            '<svg aria-hidden="true"><use href="#i-check"/></svg>' +
          '</button>' +
          '<div class="habit-main">' +
            '<div class="habit-line">' +
              '<span class="habit-swatch" aria-hidden="true"></span>' +
              '<span class="habit-name">' + esc(h.name) + '</span>' +
              '<span class="habit-streak' + (streak > 0 ? ' is-hot' : '') + '" title="Consecutive days at target">' + streak + 'd streak</span>' +
            '</div>' +
            '<div class="habit-meta">' + esc(h.note) + '</div>' +
            progress +
          '</div>' +
          stepper +
        '</li>'
      );
    }).join('');
  }

  function onHabitClick(event) {
    const btn = event.target.closest('button[data-action]');
    if (!btn) return;
    const h = BY_ID[btn.dataset.habit];
    if (!h) return;
    const key = H.dateKey(today);
    const cur = H.valueOn(state.log, key, h.id);
    let next = cur;
    if (btn.dataset.action === 'toggle') next = cur >= h.target ? 0 : h.target;
    else if (btn.dataset.action === 'inc') next = Math.min(h.target, cur + h.step);
    else if (btn.dataset.action === 'dec') next = Math.max(0, cur - h.step);
    if (next === cur) return;
    state = H.withHabitValue(state, key, h.id, next);
    persist();
    render();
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
    const segments = HABITS.map(function (h) {
      const share = stats.totalDone > 0 ? stats.perHabit[h.id].doneDays / stats.totalDone : 0;
      if (share <= 0) return '';
      const seg = share * 100;
      const gap = seg >= 99.9 ? 0 : (seg > 2.5 ? 1.1 : 0);
      const dash = Math.max(0.01, seg - gap);
      const circle = '<circle cx="82" cy="82" r="60" fill="none" stroke="' + h.color + '" stroke-width="14" pathLength="100" stroke-dasharray="' +
        dash.toFixed(2) + ' ' + (100 - dash).toFixed(2) + '" stroke-dashoffset="' + (-offset).toFixed(2) + '" transform="rotate(-90 82 82)"></circle>';
      offset += seg;
      return circle;
    }).join('');

    const label = 'Overall completion over the last ' + stats.days + ' days is ' + pctText(stats.rate) + '. Share of kept check-ins by habit: ' + HABITS.map(function (h) {
      const share = stats.totalDone > 0 ? stats.perHabit[h.id].doneDays / stats.totalDone : 0;
      return h.name + ' ' + pctText(share);
    }).join(', ');
    return '<svg viewBox="0 0 164 164" role="img" aria-label="' + esc(label) + '">' +
      '<circle cx="82" cy="82" r="60" fill="none" stroke="#292824" stroke-width="14"></circle>' +
      segments +
      '<circle cx="82" cy="82" r="50" fill="none" stroke="#292824" stroke-width="1" opacity=".6"></circle>' +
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
    const lastDot = '<circle cx="' + r1(x(n - 1)) + '" cy="' + r1(y(last.ratio)) + '" r="3.5" fill="#a9b665" stroke="#191a17" stroke-width="2"></circle>';

    const band = n > 1 ? plotW / (n - 1) : plotW;
    const hits = stats.series.map(function (p, i) {
      const cx = x(i);
      const rx = Math.max(L, cx - band / 2);
      const rw = Math.min(W - R, cx + band / 2) - rx;
      const dateLabel = p.date.toLocaleDateString('en-US', { weekday: 'short', day: 'numeric', month: 'short' });
      const tip = dateLabel + ' · ' + p.done + '/5 habits · ' + pctText(p.ratio) + ' · 7d avg ' + pctText(p.rolling);
      return '<rect class="hit" x="' + r1(rx) + '" y="' + T + '" width="' + r1(Math.max(1, rw)) + '" height="' + plotH + '"><title>' + esc(tip) + '</title></rect>';
    }).join('');

    const tickCount = W < 420 ? 4 : 5;
    const seen = {};
    let xLabels = '';
    for (let k = 0; k < tickCount; k++) {
      const idx = n === 1 ? 0 : Math.round((k * (n - 1)) / (tickCount - 1));
      if (seen[idx]) continue;
      seen[idx] = true;
      const anchor = k === 0 && idx === 0 ? 'start' : (idx === n - 1 ? 'end' : 'middle');
      const label = stats.series[idx].date.toLocaleDateString('en-US', { day: 'numeric', month: 'short' });
      xLabels += '<text class="tick" x="' + r1(x(idx)) + '" y="' + (Ht - 5) + '" text-anchor="' + anchor + '">' + esc(label) + '</text>';
    }

    const zeroNote = stats.totalDone === 0
      ? '<text x="' + r1(L + plotW / 2) + '" y="' + r1(T + plotH / 2 - 8) + '" text-anchor="middle" font-size="10">// no check-ins in this range yet</text>'
      : '';

    const aria = 'Daily completion over the last ' + n + ' days: ' + pctText(stats.rate) + ' average, ' + stats.totalDone + ' check-ins kept.';

    return '<svg viewBox="0 0 ' + W + ' ' + Ht + '" width="' + W + '" height="' + Ht + '" role="img" aria-label="' + esc(aria) + '">' +
      '<defs><linearGradient id="trend-fill" x1="0" y1="0" x2="0" y2="1">' +
        '<stop offset="0%" stop-color="#a9b665" stop-opacity=".34"></stop>' +
        '<stop offset="100%" stop-color="#a9b665" stop-opacity="0"></stop>' +
      '</linearGradient></defs>' +
      grid +
      '<path d="' + areaPath + '" fill="url(#trend-fill)"></path>' +
      '<path d="' + linePath + '" fill="none" stroke="#a9b665" stroke-width="1.6" stroke-linejoin="round" stroke-linecap="round"></path>' +
      '<path d="' + rollPath + '" fill="none" stroke="#d7c483" stroke-width="1.3" stroke-dasharray="4 4" stroke-linejoin="round" opacity=".9"></path>' +
      lastDot +
      hits +
      xLabels +
      zeroNote +
    '</svg>';
  }

  function syncRangeButtons() {
    const buttons = document.querySelectorAll('.seg button');
    for (let i = 0; i < buttons.length; i++) {
      buttons[i].setAttribute('aria-pressed', String(Number(buttons[i].dataset.range) === rangeDays));
    }
  }

  function renderInsights() {
    syncRangeButtons();
    const stats = H.rangeStats(state.log, rangeDays, today);

    const legend = HABITS.map(function (h) {
      const d = stats.perHabit[h.id];
      return '<li style="--habit:' + h.color + '">' +
        '<span class="legend-swatch" aria-hidden="true"></span>' +
        '<span class="legend-name">' + esc(h.name) + '</span>' +
        '<span class="legend-count">' + d.doneDays + '/' + stats.days + 'd</span>' +
        '<span class="legend-pct">' + pctText(d.frac) + '</span>' +
      '</li>';
    }).join('');

    $('insights-body').innerHTML =
      '<div class="insight-top">' +
        '<div class="donut">' + buildDonut(stats) +
          '<div class="donut-center"><b>' + pctText(stats.rate) + '</b><span>kept · ' + stats.days + 'd</span></div>' +
        '</div>' +
        '<ul class="legend" aria-label="Completion by habit over the last ' + stats.days + ' days">' + legend + '</ul>' +
      '</div>' +
      '<div class="trend">' +
        '<div class="trend-head">' +
          '<span class="trend-title">Daily completion · last ' + stats.days + ' days</span>' +
          '<div class="trend-legend" aria-hidden="true"><span><i></i>daily</span><span><i class="avg"></i>7-day avg</span></div>' +
        '</div>' +
        '<div class="trend-chart" id="trend-chart"></div>' +
      '</div>';

    const width = $('trend-chart').clientWidth;
    lastChartWidth = width;
    $('trend-chart').innerHTML = buildTrendSvg(stats, width);
  }

  function redrawTrend() {
    const chart = $('trend-chart');
    if (!chart) return;
    const width = chart.clientWidth;
    if (!width || Math.abs(width - lastChartWidth) <= 1) return;
    lastChartWidth = width;
    chart.innerHTML = buildTrendSvg(H.rangeStats(state.log, rangeDays, today), width);
  }

  /* ---------- calendar ---------- */

  function renderCalendar() {
    const m = H.monthData(state.log, viewMonth.year, viewMonth.month, today);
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
      const dots = HABITS.map(function (h) {
        return c.doneIds.indexOf(h.id) !== -1
          ? '<span class="cal-dot on" style="--habit:' + h.color + '"></span>'
          : '<span class="cal-dot"></span>';
      }).join('');
      const dateLabel = new Date(viewMonth.year, viewMonth.month, c.day, 12)
        .toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric' });
      const label = dateLabel + (c.isToday ? ' (today)' : '') + ': ' + c.doneIds.length + ' of ' + HABITS.length + ' habits done' + (c.perfect ? ', perfect day' : '');
      return '<div class="' + cls.join(' ') + '" role="group" aria-label="' + esc(label) + '">' +
        '<span class="cal-day">' + c.day + '</span>' +
        '<span class="cal-dots" aria-hidden="true">' + dots + '</span>' +
      '</div>';
    }).join('');

    const legend = HABITS.map(function (h) {
      return '<span style="--habit:' + h.color + '"><i aria-hidden="true"></i>' + esc(h.name) + '</span>';
    }).join('');

    $('calendar-body').innerHTML =
      '<div class="cal-top"><span class="cal-month">' + monthLabel + '</span>' + summary + '</div>' +
      '<div class="cal-weekdays" aria-hidden="true">' + weekdays.map(function (d) { return '<span>' + d + '</span>'; }).join('') + '</div>' +
      '<div class="cal-grid" role="group" aria-label="' + monthLabel + ' habit calendar">' + cells + '</div>' +
      '<div class="cal-legend" aria-label="Habit colours">' + legend + '</div>';
  }

  function shiftMonth(delta) {
    let month = viewMonth.month + delta;
    let year = viewMonth.year;
    if (month < 0) { month = 11; year--; }
    else if (month > 11) { month = 0; year++; }
    viewMonth = { year: year, month: month };
    render();
  }

  /* ---------- render + events ---------- */

  function render() {
    const focusKey = captureFocus();
    updateClock();
    renderStats();
    renderHabits();
    renderTodos();
    renderInsights();
    renderCalendar();
    updateSaveStatus();
    restoreFocus(focusKey);
  }

  function init() {
    state = loadState();
    persist();

    $('habit-list').addEventListener('click', onHabitClick);
    $('todo-form').addEventListener('submit', onTodoSubmit);
    $('todo-list').addEventListener('click', onTodoListClick);
    $('todo-input').addEventListener('input', function () { $('todo-input').setCustomValidity(''); });
    $('todo-clear').addEventListener('click', function () {
      state = Object.assign({}, state, { todos: state.todos.filter(function (t) { return !t.done; }) });
      persist();
      render();
    });

    const rangeButtons = document.querySelectorAll('.seg button');
    for (let i = 0; i < rangeButtons.length; i++) {
      rangeButtons[i].addEventListener('click', function () {
        rangeDays = Number(rangeButtons[i].dataset.range);
        render();
      });
    }

    $('cal-prev').addEventListener('click', function () { shiftMonth(-1); });
    $('cal-next').addEventListener('click', function () { shiftMonth(1); });
    $('cal-today').addEventListener('click', function () {
      viewMonth = { year: today.getFullYear(), month: today.getMonth() };
      render();
    });

    $('reset-all').addEventListener('click', function () {
      if (!window.confirm('Reset all habits, history, and to-dos? This cannot be undone.')) return;
      state = H.sanitizeState(null);
      rangeDays = 30;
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

    render();
    window.setInterval(tick, 15000);
  }

  init();
})();
