/* Pure habit/streak logic. No DOM here; loaded by app.js and by the tests. */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.Habits = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const MAX_HABITS = 16;
  const MAX_HABIT_NAME = 40;
  const MAX_UNIT_LEN = 12;
  const MAX_NOTE_LEN = 80;
  const MAX_TARGET = 100000;
  const MAX_TODOS = 200;
  const MAX_TODO_LEN = 160;
  const STORAGE_KEY = 'reckoner.habits.v1';
  const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
  const HABIT_ID_RE = /^[A-Za-z0-9_-]{1,40}$/;
  const HEX_RE = /^#[0-9a-fA-F]{6}$/;
  const TOKEN_RE = /^h[1-5]$/;

  /* The starting five. Their colours are theme tokens (h1..h5) so they adapt to
     every theme; habits added by the user store a fixed #rrggbb colour. */
  const DEFAULT_HABITS = Object.freeze([
    Object.freeze({ id: 'reading', name: 'Reading', note: 'daily check', target: 1, step: 1, unit: '', color: 'h1' }),
    Object.freeze({ id: 'journalling', name: 'Journalling', note: 'writing · daily check', target: 1, step: 1, unit: '', color: 'h2' }),
    Object.freeze({ id: 'skipping', name: 'Skipping', note: 'jump rope · 1,000 reps', target: 1000, step: 100, unit: 'skips', color: 'h3' }),
    Object.freeze({ id: 'assignments', name: 'Assignments', note: 'deep work · 2 hrs', target: 120, step: 30, unit: 'min', color: 'h4' }),
    Object.freeze({ id: 'studying', name: 'Studying', note: 'focused study · 2 hrs', target: 120, step: 30, unit: 'min', color: 'h5' })
  ]);

  function defaultHabits() {
    return DEFAULT_HABITS.map(function (h) { return Object.assign({}, h); });
  }

  function pad2(n) { return String(n).padStart(2, '0'); }

  /** Local-date key, never UTC (toISOString would shift the day). */
  function dateKey(date) {
    return date.getFullYear() + '-' + pad2(date.getMonth() + 1) + '-' + pad2(date.getDate());
  }

  /** Date-only values live at local noon so DST shifts can't move them a day. */
  function dayOf(date) {
    return new Date(date.getFullYear(), date.getMonth(), date.getDate(), 12);
  }

  function today(now) { return dayOf(now || new Date()); }

  function parseKey(key) {
    if (typeof key !== 'string' || !DATE_RE.test(key)) return null;
    const parts = key.split('-').map(Number);
    const dt = new Date(parts[0], parts[1] - 1, parts[2], 12);
    if (dt.getFullYear() !== parts[0] || dt.getMonth() !== parts[1] - 1 || dt.getDate() !== parts[2]) return null;
    return dt;
  }

  function addDays(date, n) {
    return new Date(date.getFullYear(), date.getMonth(), date.getDate() + n, 12);
  }

  function isColorToken(color) { return typeof color === 'string' && TOKEN_RE.test(color); }
  function isHexColor(color) { return typeof color === 'string' && HEX_RE.test(color); }
  function normalizeColor(color) {
    if (isColorToken(color)) return color;
    if (isHexColor(color)) return color.toLowerCase();
    return null;
  }

  function getHabit(habits, id) {
    if (!Array.isArray(habits)) return null;
    for (let i = 0; i < habits.length; i++) if (habits[i] && habits[i].id === id) return habits[i];
    return null;
  }

  function autoNote(target, unit) {
    const u = typeof unit === 'string' ? unit.trim() : '';
    if (target <= 1) return u ? '1 ' + u + ' / day' : 'daily check';
    const t = Number(target).toLocaleString('en-US');
    return u ? t + ' ' + u + ' / day' : t + ' / day';
  }

  function valueOn(habits, log, key, id) {
    const h = getHabit(habits, id);
    if (!h) return 0;
    const entry = log && log[key];
    const v = entry ? Number(entry[id]) : 0;
    if (!Number.isFinite(v) || v <= 0) return 0;
    return Math.min(h.target, v);
  }

  function isDoneOn(habits, log, key, id) {
    const h = getHabit(habits, id);
    return !!h && valueOn(habits, log, key, id) >= h.target;
  }

  function doneIdsOn(habits, log, key) {
    if (!Array.isArray(habits)) return [];
    return habits.filter(function (h) { return isDoneOn(habits, log, key, h.id); }).map(function (h) { return h.id; });
  }

  function countDoneOn(habits, log, key) { return doneIdsOn(habits, log, key).length; }

  function allDoneOn(habits, log, key) {
    return Array.isArray(habits) && habits.length > 0 && countDoneOn(habits, log, key) === habits.length;
  }

  function withHabitValue(state, key, id, nextValue) {
    const h = getHabit(state.habits, id);
    if (!h || !parseKey(key)) return state;
    const n = Number(nextValue);
    const value = Number.isFinite(n) ? Math.max(0, Math.min(h.target, Math.round(n))) : 0;
    const log = Object.assign({}, state.log);
    const entry = Object.assign({}, log[key] || {});
    if (value > 0) entry[id] = value;
    else delete entry[id];
    if (Object.keys(entry).length) log[key] = entry;
    else delete log[key];
    return Object.assign({}, state, { log: log });
  }

  /* A day only counts as missed once it is over: if today isn't complete yet,
     the run is measured up to yesterday instead of being reset. */
  function streakBack(log, predicate, fromDate) {
    let cursor = dayOf(fromDate);
    if (!predicate(dateKey(cursor))) cursor = addDays(cursor, -1);
    let n = 0;
    while (n < 10000 && predicate(dateKey(cursor))) {
      n++;
      cursor = addDays(cursor, -1);
    }
    return n;
  }

  function habitStreak(habits, log, id, fromDate) {
    return streakBack(log, function (k) { return isDoneOn(habits, log, k, id); }, fromDate);
  }

  function overallStreak(habits, log, fromDate) {
    return streakBack(log, function (k) { return allDoneOn(habits, log, k); }, fromDate);
  }

  function bestStreak(log, predicate) {
    const complete = Object.keys(log || {})
      .filter(function (k) { return parseKey(k) && predicate(k); })
      .sort();
    let best = 0;
    let run = 0;
    let prev = null;
    for (const k of complete) {
      if (prev && dateKey(addDays(parseKey(prev), 1)) === k) run++;
      else run = 1;
      if (run > best) best = run;
      prev = k;
    }
    return best;
  }

  function bestOverallStreak(habits, log) {
    return bestStreak(log, function (k) { return allDoneOn(habits, log, k); });
  }

  function habitBestStreak(habits, log, id) {
    return bestStreak(log, function (k) { return isDoneOn(habits, log, k, id); });
  }

  function completedDayCount(habits, log, predicate) {
    return Object.keys(log || {}).filter(function (k) { return parseKey(k) && predicate(k); }).length;
  }

  /* Rows for /data/streaks.csv (derived snapshot, one overall row + one per habit). */
  function buildStreakRows(habits, log, asOf) {
    const list = Array.isArray(habits) ? habits : [];
    const ref = typeof asOf === 'string' && parseKey(asOf) ? parseKey(asOf) : dayOf(asOf || new Date());
    const asOfKey = dateKey(ref);
    const rows = [{
      as_of: asOfKey,
      scope: 'overall',
      habit_id: '',
      name: 'All habits',
      current_streak: overallStreak(list, log, ref),
      best_streak: bestOverallStreak(list, log),
      total_days_done: completedDayCount(list, log, function (k) { return allDoneOn(list, log, k); })
    }];
    list.forEach(function (h) {
      rows.push({
        as_of: asOfKey,
        scope: 'habit',
        habit_id: h.id,
        name: h.name,
        current_streak: habitStreak(list, log, h.id, ref),
        best_streak: habitBestStreak(list, log, h.id),
        total_days_done: completedDayCount(list, log, function (k) { return isDoneOn(list, log, k, h.id); })
      });
    });
    return rows;
  }

  function periodStats(habits, log, start, end) {
    const list = Array.isArray(habits) ? habits : [];
    const nH = list.length;
    const utcDay = function (d) { return Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()); };
    const n = Math.max(1, Math.round((utcDay(end) - utcDay(start)) / 86400000) + 1);
    const padStart = addDays(start, -6);
    const counts = [];
    for (let d = padStart; dateKey(d) <= dateKey(end); d = addDays(d, 1)) {
      counts.push(countDoneOn(list, log, dateKey(d)));
    }

    const perHabit = {};
    list.forEach(function (h) { perHabit[h.id] = { doneDays: 0, frac: 0 }; });
    const series = [];
    let totalDone = 0;

    for (let i = 0; i < n; i++) {
      const date = addDays(start, i);
      const key = dateKey(date);
      const ids = doneIdsOn(list, log, key);
      ids.forEach(function (id) { perHabit[id].doneDays++; });
      totalDone += ids.length;
      const idx = 6 + i;
      const window = counts.slice(Math.max(0, idx - 6), idx + 1);
      const windowSum = window.reduce(function (a, b) { return a + b; }, 0);
      series.push({
        key: key,
        date: date,
        done: ids.length,
        ratio: nH ? ids.length / nH : 0,
        rolling: nH ? windowSum / (window.length * nH) : 0
      });
    }
    list.forEach(function (h) { perHabit[h.id].frac = perHabit[h.id].doneDays / n; });

    return {
      days: n,
      startKey: dateKey(start),
      endKey: dateKey(end),
      totalDone: totalDone,
      possible: n * nH,
      rate: nH ? totalDone / (n * nH) : 0,
      perHabit: perHabit,
      series: series
    };
  }

  /* Rolling window helper retained for the old range-based chart/tests. */
  function rangeStats(habits, log, days, endDate) {
    const end = dayOf(endDate || new Date());
    const n = Math.max(1, Math.floor(days));
    const start = addDays(end, -(n - 1));
    return periodStats(habits, log, start, end);
  }

  /* Consistency since the service started being used: every calendar day from start through
     end (inclusive) counts as an opportunity, including missed days. */
  function lifetimeStats(habits, log, start, endDate) {
    const list = Array.isArray(habits) ? habits : [];
    const end = dayOf(endDate || new Date());
    let startDay = null;
    if (typeof start === 'string') startDay = parseKey(start);
    else if (start instanceof Date && !isNaN(start.getTime())) startDay = dayOf(start);
    if (!startDay) {
      const keys = Object.keys(log || {}).filter(function (k) { return !!parseKey(k); }).sort();
      startDay = keys.length ? parseKey(keys[0]) : end;
    }
    if (startDay.getTime() > end.getTime()) startDay = end;
    return periodStats(list, log, startDay, end);
  }

  function monthData(habits, log, year, month, refDate) {
    const list = Array.isArray(habits) ? habits : [];
    const ref = dayOf(refDate || new Date());
    const todayKey = dateKey(ref);
    const currentMonthStart = new Date(ref.getFullYear(), ref.getMonth(), 1, 12);
    const viewStart = new Date(year, month, 1, 12);
    const offset = (viewStart.getDay() + 6) % 7; // Monday-first grid
    const daysInMonth = new Date(year, month + 1, 0).getDate();
    const totalCells = Math.ceil((offset + daysInMonth) / 7) * 7;
    const consideredDays = viewStart.getTime() === currentMonthStart.getTime()
      ? ref.getDate()
      : (viewStart < currentMonthStart ? daysInMonth : 0);

    const cells = [];
    let perfect = 0;
    let doneTotal = 0;
    for (let i = 0; i < totalCells; i++) {
      const d = new Date(year, month, 1 - offset + i, 12);
      const key = dateKey(d);
      const inMonth = d.getMonth() === month && d.getFullYear() === year;
      const done = inMonth ? doneIdsOn(list, log, key) : [];
      const isPerfect = inMonth && list.length > 0 && done.length === list.length;
      if (inMonth) {
        doneTotal += done.length;
        if (isPerfect) perfect++;
      }
      cells.push({
        key: key,
        day: d.getDate(),
        inMonth: inMonth,
        isToday: key === todayKey && inMonth,
        isFuture: d.getTime() > ref.getTime(),
        doneIds: done,
        perfect: isPerfect
      });
    }

    const rate = (consideredDays && list.length) ? doneTotal / (consideredDays * list.length) : 0;
    return { year: year, month: month, cells: cells, weeks: totalCells / 7, perfect: perfect, rate: rate, consideredDays: consideredDays };
  }

  /* ---------- adding / removing habits ---------- */

  function addHabit(state, input) {
    const current = state && Array.isArray(state.habits) ? state.habits : [];
    if (current.length >= MAX_HABITS) {
      return { state: state, habit: null, error: 'Habit limit reached (' + MAX_HABITS + '). Remove one first.' };
    }
    const raw = input && typeof input === 'object' ? input : {};
    const name = typeof raw.name === 'string' ? raw.name.trim().replace(/\s+/g, ' ') : '';
    if (!name) return { state: state, habit: null, error: 'Give the habit a name.' };
    if (name.length > MAX_HABIT_NAME) return { state: state, habit: null, error: 'Name must be ' + MAX_HABIT_NAME + ' characters or fewer.' };
    if (current.some(function (h) { return h.name.toLowerCase() === name.toLowerCase(); })) {
      return { state: state, habit: null, error: 'A habit named "' + name + '" already exists.' };
    }

    const target = Number(raw.target);
    if (!Number.isInteger(target) || target < 1 || target > MAX_TARGET) {
      return { state: state, habit: null, error: 'Daily target must be a whole number from 1 to ' + MAX_TARGET.toLocaleString('en-US') + '.' };
    }

    let step = (raw.step === '' || raw.step === null || raw.step === undefined) ? 1 : Number(raw.step);
    if (!Number.isInteger(step) || step < 1) {
      return { state: state, habit: null, error: 'Step must be a whole number of at least 1.' };
    }
    if (target === 1) step = 1;
    else if (step > target) {
      return { state: state, habit: null, error: 'Step cannot be larger than the daily target.' };
    }

    const rawUnit = typeof raw.unit === 'string' ? raw.unit.trim() : '';
    if (rawUnit.length > MAX_UNIT_LEN) {
      return { state: state, habit: null, error: 'Unit must be ' + MAX_UNIT_LEN + ' characters or fewer.' };
    }

    const color = normalizeColor(raw.color);
    if (!color) return { state: state, habit: null, error: 'Pick a valid colour.' };

    let id = (typeof raw.id === 'string' && HABIT_ID_RE.test(raw.id) && !getHabit(current, raw.id))
      ? raw.id
      : 'h' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
    while (getHabit(current, id)) id += Math.floor(Math.random() * 10);

    const habit = { id: id, name: name, note: autoNote(target, rawUnit), target: target, step: step, unit: rawUnit, color: color };
    return {
      state: Object.assign({}, state, { habits: current.concat([habit]) }),
      habit: habit,
      error: null
    };
  }

  function removeHabit(state, id) {
    const current = state && Array.isArray(state.habits) ? state.habits : [];
    if (!getHabit(current, id)) return state;
    const habits = current.filter(function (h) { return h.id !== id; });
    const log = {};
    Object.keys(state.log || {}).forEach(function (key) {
      const entry = state.log[key];
      if (!entry || typeof entry !== 'object') return;
      const next = Object.assign({}, entry);
      delete next[id];
      if (Object.keys(next).length) log[key] = next;
    });
    return Object.assign({}, state, { habits: habits, log: log });
  }

  /* ---------- storage sanitising / migration ---------- */

  function cleanHabit(raw, usedIds, index) {
    if (!raw || typeof raw !== 'object') return null;
    const name = typeof raw.name === 'string' ? raw.name.trim().replace(/\s+/g, ' ').slice(0, MAX_HABIT_NAME) : '';
    if (!name) return null;
    let id = typeof raw.id === 'string' && HABIT_ID_RE.test(raw.id.trim()) ? raw.id.trim() : 'h' + (index + 1);
    let n = index;
    while (usedIds.has(id) || !HABIT_ID_RE.test(id)) {
      n++;
      id = ('h' + n).slice(0, 40);
    }
    usedIds.add(id);

    const targetNum = Number(raw.target);
    const target = Number.isFinite(targetNum) ? Math.max(1, Math.min(MAX_TARGET, Math.round(targetNum))) : 1;
    const stepNum = Number(raw.step);
    let step = Number.isFinite(stepNum) ? Math.max(1, Math.min(target, Math.round(stepNum))) : 1;
    if (target === 1) step = 1;
    const unit = typeof raw.unit === 'string' ? raw.unit.trim().slice(0, MAX_UNIT_LEN) : '';
    const color = normalizeColor(raw.color) || ('h' + ((index % 5) + 1));
    const note = typeof raw.note === 'string' && raw.note.trim()
      ? raw.note.trim().slice(0, MAX_NOTE_LEN)
      : autoNote(target, unit);
    return { id: id, name: name, note: note, target: target, step: step, unit: unit, color: color };
  }

  function sanitizeState(raw) {
    const out = { habits: [], log: {}, todos: [] };
    if (!raw || typeof raw !== 'object') {
      out.habits = defaultHabits();
      return out;
    }

    if (Array.isArray(raw.habits)) {
      const used = new Set();
      raw.habits.slice(0, MAX_HABITS * 2).forEach(function (rh, i) {
        if (out.habits.length >= MAX_HABITS) return;
        const h = cleanHabit(rh, used, i);
        if (h) out.habits.push(h);
      });
      // An intentionally empty habit list stays empty; only an array of corrupt rows
      // (rows existed, none valid) falls back to the default five. A missing habits.csv
      // means a brand-new/legacy store and gets the defaults too (handled in the else).
      if (raw.habits.length > 0 && out.habits.length === 0) out.habits = defaultHabits();
    } else {
      out.habits = defaultHabits();
    }

    if (raw.log && typeof raw.log === 'object' && !Array.isArray(raw.log)) {
      Object.keys(raw.log).slice(0, 5000).forEach(function (key) {
        if (!parseKey(key) || !raw.log[key] || typeof raw.log[key] !== 'object') return;
        const entry = {};
        out.habits.forEach(function (h) {
          const v = Number(raw.log[key][h.id]);
          if (Number.isFinite(v) && v > 0) entry[h.id] = Math.min(h.target, Math.round(v));
        });
        if (Object.keys(entry).length) out.log[key] = entry;
      });
    }

    if (Array.isArray(raw.todos)) {
      const seen = new Set();
      raw.todos.slice(0, MAX_TODOS).forEach(function (t, i) {
        if (!t || typeof t !== 'object') return;
        const text = typeof t.text === 'string' ? t.text.trim().slice(0, MAX_TODO_LEN) : '';
        if (!text) return;
        let id = typeof t.id === 'string' && t.id.trim() ? t.id.trim().slice(0, 64) : 'todo-' + i;
        if (seen.has(id)) id = id + '-' + i;
        seen.add(id);
        const createdAt = Number(t.createdAt);
        out.todos.push({ id: id, text: text, done: t.done === true, createdAt: Number.isFinite(createdAt) ? createdAt : 0 });
      });
    }
    return out;
  }

  return {
    DEFAULT_HABITS: DEFAULT_HABITS,
    defaultHabits: defaultHabits,
    STORAGE_KEY: STORAGE_KEY,
    MAX_HABITS: MAX_HABITS,
    MAX_HABIT_NAME: MAX_HABIT_NAME,
    MAX_UNIT_LEN: MAX_UNIT_LEN,
    MAX_TARGET: MAX_TARGET,
    MAX_TODOS: MAX_TODOS,
    MAX_TODO_LEN: MAX_TODO_LEN,
    dateKey: dateKey,
    today: today,
    parseKey: parseKey,
    addDays: addDays,
    isColorToken: isColorToken,
    isHexColor: isHexColor,
    normalizeColor: normalizeColor,
    getHabit: getHabit,
    autoNote: autoNote,
    valueOn: valueOn,
    isDoneOn: isDoneOn,
    doneIdsOn: doneIdsOn,
    countDoneOn: countDoneOn,
    allDoneOn: allDoneOn,
    withHabitValue: withHabitValue,
    habitStreak: habitStreak,
    overallStreak: overallStreak,
    bestOverallStreak: bestOverallStreak,
    habitBestStreak: habitBestStreak,
    buildStreakRows: buildStreakRows,
    rangeStats: rangeStats,
    lifetimeStats: lifetimeStats,
    monthData: monthData,
    addHabit: addHabit,
    removeHabit: removeHabit,
    sanitizeState: sanitizeState
  };
});
