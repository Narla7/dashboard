/* Pure habit/streak logic. No DOM here; loaded by app.js and by the tests. */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.Habits = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const HABITS = Object.freeze([
    Object.freeze({ id: 'reading', name: 'Reading', note: 'daily check', target: 1, step: 1, unit: '', color: '#a9b665', binary: true }),
    Object.freeze({ id: 'journalling', name: 'Journalling', note: 'writing · daily check', target: 1, step: 1, unit: '', color: '#d7c483', binary: true }),
    Object.freeze({ id: 'skipping', name: 'Skipping', note: 'jump rope · 1,000 reps', target: 1000, step: 100, unit: 'skips', color: '#7daea3', binary: false }),
    Object.freeze({ id: 'assignments', name: 'Assignments', note: 'deep work · 2 hrs', target: 120, step: 30, unit: 'min', color: '#e78a4e', binary: false }),
    Object.freeze({ id: 'studying', name: 'Studying', note: 'focused study · 2 hrs', target: 120, step: 30, unit: 'min', color: '#d3869b', binary: false })
  ]);

  const BY_ID = Object.fromEntries(HABITS.map(function (h) { return [h.id, h]; }));
  const STORAGE_KEY = 'reckoner.habits.v1';
  const MAX_TODOS = 200;
  const MAX_TODO_LEN = 160;
  const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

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

  function valueOn(log, key, id) {
    const h = BY_ID[id];
    if (!h) return 0;
    const entry = log && log[key];
    const v = entry ? Number(entry[id]) : 0;
    if (!Number.isFinite(v) || v <= 0) return 0;
    return Math.min(h.target, v);
  }

  function isDoneOn(log, key, id) {
    const h = BY_ID[id];
    return !!h && valueOn(log, key, id) >= h.target;
  }

  function doneIdsOn(log, key) {
    return HABITS.filter(function (h) { return isDoneOn(log, key, h.id); }).map(function (h) { return h.id; });
  }

  function countDoneOn(log, key) { return doneIdsOn(log, key).length; }

  function allDoneOn(log, key) { return countDoneOn(log, key) === HABITS.length; }

  function withHabitValue(state, key, id, nextValue) {
    const h = BY_ID[id];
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

  function habitStreak(log, id, fromDate) {
    return streakBack(log, function (k) { return isDoneOn(log, k, id); }, fromDate);
  }

  function overallStreak(log, fromDate) {
    return streakBack(log, function (k) { return allDoneOn(log, k); }, fromDate);
  }

  function bestOverallStreak(log) {
    const complete = Object.keys(log || {})
      .filter(function (k) { return parseKey(k) && allDoneOn(log, k); })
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

  function rangeStats(log, days, endDate) {
    const end = dayOf(endDate || new Date());
    const n = Math.max(1, Math.floor(days));
    const start = addDays(end, -(n - 1));
    const padStart = addDays(start, -6);
    const counts = [];
    for (let d = padStart; dateKey(d) <= dateKey(end); d = addDays(d, 1)) {
      counts.push(countDoneOn(log, dateKey(d)));
    }

    const perHabit = {};
    HABITS.forEach(function (h) { perHabit[h.id] = { doneDays: 0, frac: 0 }; });
    const series = [];
    let totalDone = 0;

    for (let i = 0; i < n; i++) {
      const date = addDays(start, i);
      const key = dateKey(date);
      const ids = doneIdsOn(log, key);
      ids.forEach(function (id) { perHabit[id].doneDays++; });
      totalDone += ids.length;
      const idx = 6 + i;
      const window = counts.slice(Math.max(0, idx - 6), idx + 1);
      const windowSum = window.reduce(function (a, b) { return a + b; }, 0);
      series.push({
        key: key,
        date: date,
        done: ids.length,
        ratio: ids.length / HABITS.length,
        rolling: windowSum / (window.length * HABITS.length)
      });
    }
    HABITS.forEach(function (h) { perHabit[h.id].frac = perHabit[h.id].doneDays / n; });

    return { days: n, totalDone: totalDone, possible: n * HABITS.length, rate: totalDone / (n * HABITS.length), perHabit: perHabit, series: series };
  }

  function monthData(log, year, month, refDate) {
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
      const done = inMonth ? doneIdsOn(log, key) : [];
      const isPerfect = inMonth && done.length === HABITS.length;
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

    const rate = consideredDays ? doneTotal / (consideredDays * HABITS.length) : 0;
    return { year: year, month: month, cells: cells, weeks: totalCells / 7, perfect: perfect, rate: rate, consideredDays: consideredDays };
  }

  function sanitizeState(raw) {
    const out = { log: {}, todos: [] };
    if (!raw || typeof raw !== 'object') return out;

    if (raw.log && typeof raw.log === 'object' && !Array.isArray(raw.log)) {
      Object.keys(raw.log).slice(0, 5000).forEach(function (key) {
        if (!parseKey(key) || !raw.log[key] || typeof raw.log[key] !== 'object') return;
        const entry = {};
        HABITS.forEach(function (h) {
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
    HABITS: HABITS,
    BY_ID: BY_ID,
    STORAGE_KEY: STORAGE_KEY,
    MAX_TODOS: MAX_TODOS,
    MAX_TODO_LEN: MAX_TODO_LEN,
    dateKey: dateKey,
    today: today,
    parseKey: parseKey,
    addDays: addDays,
    valueOn: valueOn,
    isDoneOn: isDoneOn,
    doneIdsOn: doneIdsOn,
    countDoneOn: countDoneOn,
    allDoneOn: allDoneOn,
    withHabitValue: withHabitValue,
    habitStreak: habitStreak,
    overallStreak: overallStreak,
    bestOverallStreak: bestOverallStreak,
    rangeStats: rangeStats,
    monthData: monthData,
    sanitizeState: sanitizeState
  };
});
