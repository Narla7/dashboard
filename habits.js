/* Pure habit/streak logic. No DOM here; loaded by app.js, server.js and the tests. */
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
  const MAX_PAUSE_ROWS = 5000;
  const MAX_PAUSE_RANGE_DAYS = 366;
  const MAX_NOTE_TEXT = 1000;
  const MAX_NOTES = 2000;
  const STORAGE_KEY = 'reckoner.habits.v1';
  const DEFAULT_DAYS = '1111111'; // Monday..Sunday
  const PAUSE_ALL = '*';
  const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
  const HABIT_ID_RE = /^[A-Za-z0-9_-]{1,40}$/;
  const HEX_RE = /^#[0-9a-fA-F]{6}$/;
  const TOKEN_RE = /^h[1-5]$/;

  /* The starting five. Their colours are theme tokens (h1..h5); defaults have no fixed
     startDate until they are sanitised for a user (then they start at account creation). */
  const DEFAULT_HABITS = Object.freeze([
    Object.freeze({ id: 'reading', name: 'Reading', note: 'daily check', target: 1, step: 1, unit: '', color: 'h1', startDate: '', archivedOn: '', days: DEFAULT_DAYS }),
    Object.freeze({ id: 'journalling', name: 'Journalling', note: 'writing · daily check', target: 1, step: 1, unit: '', color: 'h2', startDate: '', archivedOn: '', days: DEFAULT_DAYS }),
    Object.freeze({ id: 'skipping', name: 'Skipping', note: 'jump rope · 1,000 reps', target: 1000, step: 100, unit: 'skips', color: 'h3', startDate: '', archivedOn: '', days: DEFAULT_DAYS }),
    Object.freeze({ id: 'assignments', name: 'Assignments', note: 'deep work · 2 hrs', target: 120, step: 30, unit: 'min', color: 'h4', startDate: '', archivedOn: '', days: DEFAULT_DAYS }),
    Object.freeze({ id: 'studying', name: 'Studying', note: 'focused study · 2 hrs', target: 120, step: 30, unit: 'min', color: 'h5', startDate: '', archivedOn: '', days: DEFAULT_DAYS })
  ]);

  function defaultHabits(startDate) {
    const start = typeof startDate === 'string' && startDate ? startDate : '';
    return DEFAULT_HABITS.map(function (h) { return Object.assign({}, h, { startDate: start }); });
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

  function validKey(key) { return typeof key === 'string' && !!parseKey(key); }

  function addDays(date, n) {
    return new Date(date.getFullYear(), date.getMonth(), date.getDate() + n, 12);
  }

  function daysBetween(a, b) {
    return Math.round((Date.UTC(b.getFullYear(), b.getMonth(), b.getDate()) - Date.UTC(a.getFullYear(), a.getMonth(), a.getDate())) / 86400000);
  }

  function isColorToken(color) { return typeof color === 'string' && TOKEN_RE.test(color); }
  function isHexColor(color) { return typeof color === 'string' && HEX_RE.test(color); }
  function normalizeColor(color) {
    if (isColorToken(color)) return color;
    if (isHexColor(color)) return color.toLowerCase();
    return null;
  }

  function normalizeDays(value) {
    if (typeof value !== 'string') return null;
    const s = value.trim();
    return /^[01]{7}$/.test(s) && s.indexOf('1') !== -1 ? s : null;
  }

  function habitDays(habit) { return normalizeDays(habit && habit.days) || DEFAULT_DAYS; }
  function habitStart(habit) { return habit && validKey(habit.startDate) ? habit.startDate : ''; }
  function habitArchivedOn(habit) { return habit && validKey(habit.archivedOn) ? habit.archivedOn : ''; }

  function weekdayIndex(key) {
    const dt = parseKey(key);
    if (!dt) return -1;
    return (dt.getDay() + 6) % 7; // Monday = 0 .. Sunday = 6
  }

  function habitStartedOn(habit, key) {
    const start = habitStart(habit);
    return !start || key >= start;
  }

  function habitActiveOn(habit, key) {
    if (!habitStartedOn(habit, key)) return false;
    const archived = habitArchivedOn(habit);
    return !archived || key < archived;
  }

  function habitScheduledOn(habit, key) {
    const idx = weekdayIndex(key);
    return idx >= 0 && habitDays(habit)[idx] === '1';
  }

  function isHabitPaused(pauses, habitId, key) {
    if (!Array.isArray(pauses)) return false;
    for (let i = 0; i < pauses.length; i++) {
      const p = pauses[i];
      if (p && p.date === key && (p.habitId === PAUSE_ALL || p.habitId === habitId)) return true;
    }
    return false;
  }

  /** Required on a date = started, not archived, scheduled for that weekday, not paused. */
  function isHabitRequiredOn(habit, pauses, key) {
    return !!habit && validKey(key) && habitActiveOn(habit, key) && habitScheduledOn(habit, key) && !isHabitPaused(pauses, habit.id, key);
  }

  function requiredHabitsOn(habits, pauses, key) {
    if (!Array.isArray(habits)) return [];
    return habits.filter(function (h) { return isHabitRequiredOn(h, pauses, key); });
  }

  function activeHabitsOn(habits, key) {
    if (!Array.isArray(habits)) return [];
    return habits.filter(function (h) { return habitActiveOn(h, key); });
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

  function daySummary(habits, log, key, pauses) {
    const required = requiredHabitsOn(habits, pauses, key);
    const doneIds = [];
    required.forEach(function (h) { if (isDoneOn(habits, log, key, h.id)) doneIds.push(h.id); });
    return {
      key: key,
      requiredIds: required.map(function (h) { return h.id; }),
      doneIds: doneIds,
      requiredCount: required.length,
      doneCount: doneIds.length,
      ratio: required.length ? doneIds.length / required.length : null,
      complete: required.length > 0 && doneIds.length === required.length
    };
  }

  function allDoneOn(habits, log, key, pauses) {
    return daySummary(habits, log, key, pauses).complete;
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

  /* ---------- lifecycle helpers for streaks ---------- */

  function earliestLogDate(log) {
    let min = null;
    Object.keys(log || {}).forEach(function (k) {
      const d = parseKey(k);
      if (d && (!min || d.getTime() < min.getTime())) min = d;
    });
    return min;
  }

  function latestLogDate(log) {
    let max = null;
    Object.keys(log || {}).forEach(function (k) {
      const d = parseKey(k);
      if (d && (!max || d.getTime() > max.getTime())) max = d;
    });
    return max;
  }

  function earliestHabitStart(habits) {
    let min = null;
    (habits || []).forEach(function (h) {
      const d = parseKey(habitStart(h));
      if (d && (!min || d.getTime() < min.getTime())) min = d;
    });
    return min;
  }

  function earliestRelevantDate(habits, log, fallback) {
    const a = earliestHabitStart(habits);
    const b = earliestLogDate(log);
    let min = null;
    if (a && b) min = a.getTime() < b.getTime() ? a : b;
    else min = a || b || null;
    return min || dayOf(fallback || new Date());
  }

  /* Streaks ignore neutral days (nothing was required). A required day that was missed breaks
     the run; today is still open, so an incomplete today is skipped as grace. */
  function overallStreak(habits, log, fromDate, pauses) {
    const ref = dayOf(fromDate || new Date());
    const earliest = earliestRelevantDate(habits, log, ref);
    let cursor = ref;
    let n = 0;
    while (cursor.getTime() >= earliest.getTime()) {
      const key = dateKey(cursor);
      const req = requiredHabitsOn(habits, pauses, key);
      if (req.length) {
        const complete = req.every(function (h) { return isDoneOn(habits, log, key, h.id); });
        if (complete) n++;
        else if (cursor.getTime() !== ref.getTime()) break;
      }
      cursor = addDays(cursor, -1);
    }
    return n;
  }

  function habitStreak(habits, log, id, fromDate, pauses) {
    const h = getHabit(habits, id);
    if (!h) return 0;
    const ref = dayOf(fromDate || new Date());
    const archived = parseKey(habitArchivedOn(h));
    const archivedBeforeRef = archived && archived.getTime() <= ref.getTime();
    const end = archivedBeforeRef ? addDays(archived, -1) : ref;
    const start = parseKey(habitStart(h));
    if (start && start.getTime() > end.getTime()) return 0;
    let earliest = earliestRelevantDate(habits, log, ref);
    if (start && start.getTime() > earliest.getTime()) earliest = start;
    let cursor = end;
    let n = 0;
    const grace = !archivedBeforeRef;
    while (cursor.getTime() >= earliest.getTime()) {
      const key = dateKey(cursor);
      if (isHabitRequiredOn(h, pauses, key)) {
        if (isDoneOn(habits, log, key, id)) n++;
        else if (!(grace && cursor.getTime() === end.getTime())) break;
      }
      cursor = addDays(cursor, -1);
    }
    return n;
  }

  function bestOverallStreak(habits, log, pauses) {
    const end = latestLogDate(log);
    if (!end) return 0;
    let cursor = earliestRelevantDate(habits, log, end);
    let best = 0;
    let run = 0;
    while (cursor.getTime() <= end.getTime()) {
      const key = dateKey(cursor);
      const req = requiredHabitsOn(habits, pauses, key);
      if (req.length) {
        const complete = req.every(function (h) { return isDoneOn(habits, log, key, h.id); });
        if (complete) { run++; if (run > best) best = run; } else run = 0;
      }
      cursor = addDays(cursor, 1);
    }
    return best;
  }

  function habitBestStreak(habits, log, id, pauses) {
    const h = getHabit(habits, id);
    if (!h) return 0;
    const end = latestLogDate(log);
    if (!end) return 0;
    let cursor = earliestRelevantDate(habits, log, end);
    let best = 0;
    let run = 0;
    while (cursor.getTime() <= end.getTime()) {
      const key = dateKey(cursor);
      if (isHabitRequiredOn(h, pauses, key)) {
        if (isDoneOn(habits, log, key, id)) { run++; if (run > best) best = run; } else run = 0;
      }
      cursor = addDays(cursor, 1);
    }
    return best;
  }

  function completedRequiredDays(habits, log, pauses) {
    return Object.keys(log || {}).filter(function (k) { return validKey(k) && allDoneOn(habits, log, k, pauses); }).length;
  }

  function buildStreakRows(habits, log, asOf, pauses) {
    const list = Array.isArray(habits) ? habits : [];
    const ref = typeof asOf === 'string' && parseKey(asOf) ? parseKey(asOf) : dayOf(asOf || new Date());
    const asOfKey = dateKey(ref);
    const rows = [{
      as_of: asOfKey,
      scope: 'overall',
      habit_id: '',
      name: 'All habits',
      current_streak: overallStreak(list, log, ref, pauses),
      best_streak: bestOverallStreak(list, log, pauses),
      total_days_done: completedRequiredDays(list, log, pauses)
    }];
    list.forEach(function (h) {
      const total = Object.keys(log || {}).filter(function (k) { return validKey(k) && isHabitRequiredOn(h, pauses, k) && isDoneOn(list, log, k, h.id); }).length;
      rows.push({
        as_of: asOfKey,
        scope: 'habit',
        habit_id: h.id,
        name: h.name,
        current_streak: habitStreak(list, log, h.id, ref, pauses),
        best_streak: habitBestStreak(list, log, h.id, pauses),
        total_days_done: total
      });
    });
    return rows;
  }

  /* ---------- consistency ---------- */

  function periodStats(habits, log, start, end, pauses) {
    const list = Array.isArray(habits) ? habits : [];
    const n = Math.max(1, daysBetween(start, end) + 1);
    const padStart = addDays(start, -6);
    const summaries = [];
    for (let d = padStart; d.getTime() <= end.getTime(); d = addDays(d, 1)) {
      summaries.push(daySummary(list, log, dateKey(d), pauses));
    }

    const perHabit = {};
    list.forEach(function (h) { perHabit[h.id] = { doneDays: 0, requiredDays: 0, frac: 0 }; });
    const series = [];
    let totalDone = 0;
    let possible = 0;

    for (let i = 0; i < n; i++) {
      const date = addDays(start, i);
      const key = dateKey(date);
      const s = summaries[6 + i];
      s.requiredIds.forEach(function (id) {
        perHabit[id].requiredDays++;
        if (s.doneIds.indexOf(id) !== -1) perHabit[id].doneDays++;
      });
      totalDone += s.doneCount;
      possible += s.requiredCount;
      const idx = 6 + i;
      const win = summaries.slice(Math.max(0, idx - 6), idx + 1);
      const winDone = win.reduce(function (a, b) { return a + b.doneCount; }, 0);
      const winReq = win.reduce(function (a, b) { return a + b.requiredCount; }, 0);
      series.push({
        key: key,
        date: date,
        done: s.doneCount,
        required: s.requiredCount,
        ratio: s.ratio,
        rolling: winReq ? winDone / winReq : null
      });
    }
    list.forEach(function (h) {
      const ph = perHabit[h.id];
      ph.frac = ph.requiredDays ? ph.doneDays / ph.requiredDays : 0;
    });

    return {
      days: n,
      startKey: dateKey(start),
      endKey: dateKey(end),
      totalDone: totalDone,
      possible: possible,
      rate: possible ? totalDone / possible : 0,
      perHabit: perHabit,
      series: series
    };
  }

  /* Rolling window helper retained for range-based charts/tests. */
  function rangeStats(habits, log, days, endDate, pauses) {
    const end = dayOf(endDate || new Date());
    const n = Math.max(1, Math.floor(days));
    const start = addDays(end, -(n - 1));
    return periodStats(habits, log, start, end, pauses);
  }

  /* Consistency since the service started being used: calendar days from start through end.
     Only required habit-days count as opportunities; neutral days are skipped. */
  function lifetimeStats(habits, log, start, endDate, pauses) {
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
    return periodStats(list, log, startDay, end, pauses);
  }

  function monthData(habits, log, year, month, refDate, pauses) {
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
    let requiredTotal = 0;
    for (let i = 0; i < totalCells; i++) {
      const d = new Date(year, month, 1 - offset + i, 12);
      const key = dateKey(d);
      const inMonth = d.getMonth() === month && d.getFullYear() === year;
      const isFuture = d.getTime() > ref.getTime();
      let doneIds = [];
      let requiredIds = [];
      let isPerfect = false;
      if (inMonth) {
        const s = daySummary(list, log, key, pauses);
        doneIds = s.doneIds;
        requiredIds = s.requiredIds;
        isPerfect = s.complete;
        if (!isFuture) {
          doneTotal += s.doneCount;
          requiredTotal += s.requiredCount;
          if (isPerfect) perfect++;
        }
      }
      cells.push({
        key: key,
        day: d.getDate(),
        inMonth: inMonth,
        isToday: key === todayKey && inMonth,
        isFuture: isFuture,
        doneIds: doneIds,
        requiredIds: requiredIds,
        perfect: isPerfect,
        neutral: requiredIds.length === 0
      });
    }

    const rate = requiredTotal ? doneTotal / requiredTotal : 0;
    return { year: year, month: month, cells: cells, weeks: totalCells / 7, perfect: perfect, rate: rate, consideredDays: consideredDays };
  }

  /* ---------- adding / editing / removing lives ---------- */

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

    let days = DEFAULT_DAYS;
    if (raw.days !== undefined && raw.days !== null && raw.days !== '') {
      days = normalizeDays(raw.days);
      if (!days) return { state: state, habit: null, error: 'Pick at least one day of the week.' };
    }

    let startDate = dateKey(new Date());
    if (raw.startDate !== undefined && raw.startDate !== null && raw.startDate !== '') {
      if (!validKey(raw.startDate)) return { state: state, habit: null, error: 'Start date is not a valid date.' };
      startDate = raw.startDate;
    }

    let id = (typeof raw.id === 'string' && HABIT_ID_RE.test(raw.id) && !getHabit(current, raw.id))
      ? raw.id
      : 'h' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
    while (getHabit(current, id)) id += Math.floor(Math.random() * 10);

    const habit = {
      id: id, name: name, note: autoNote(target, rawUnit), target: target, step: step,
      unit: rawUnit, color: color, startDate: startDate, archivedOn: '', days: days
    };
    return {
      state: Object.assign({}, state, { habits: current.concat([habit]) }),
      habit: habit,
      error: null
    };
  }

  function updateHabit(state, id, input) {
    const current = state && Array.isArray(state.habits) ? state.habits : [];
    const existing = getHabit(current, id);
    if (!existing) return { state: state, habit: null, error: 'Habit not found.' };
    const raw = input && typeof input === 'object' ? input : {};
    const name = typeof raw.name === 'string' ? raw.name.trim().replace(/\s+/g, ' ') : '';
    if (!name) return { state: state, habit: null, error: 'Give the habit a name.' };
    if (name.length > MAX_HABIT_NAME) return { state: state, habit: null, error: 'Name must be ' + MAX_HABIT_NAME + ' characters or fewer.' };
    if (current.some(function (h) { return h.id !== id && h.name.toLowerCase() === name.toLowerCase(); })) {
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

    let days = habitDays(existing);
    if (raw.days !== undefined && raw.days !== null && raw.days !== '') {
      days = normalizeDays(raw.days);
      if (!days) return { state: state, habit: null, error: 'Pick at least one day of the week.' };
    }

    let startDate = habitStart(existing);
    if (raw.startDate !== undefined && raw.startDate !== null && raw.startDate !== '') {
      if (!validKey(raw.startDate)) return { state: state, habit: null, error: 'Start date is not a valid date.' };
      startDate = raw.startDate;
    }
    let archivedOn = habitArchivedOn(existing);
    if (archivedOn && startDate && archivedOn < startDate) archivedOn = startDate;

    const note = (target !== existing.target || rawUnit !== existing.unit)
      ? autoNote(target, rawUnit)
      : (typeof existing.note === 'string' && existing.note ? existing.note : autoNote(target, rawUnit));
    const habit = Object.assign({}, existing, {
      name: name, note: note, target: target, step: step, unit: rawUnit, color: color, days: days,
      startDate: startDate, archivedOn: archivedOn
    });

    // Keep stored values within a lowered target so historical completion stays consistent.
    const log = {};
    Object.keys(state.log || {}).forEach(function (k) {
      const e = state.log[k];
      if (!e || typeof e !== 'object') return;
      const ne = Object.assign({}, e);
      if (ne[id] !== undefined) {
        const v = Math.min(target, Math.max(0, Number(ne[id]) || 0));
        if (v > 0) ne[id] = v; else delete ne[id];
      }
      if (Object.keys(ne).length) log[k] = ne;
    });

    return {
      state: Object.assign({}, state, {
        habits: current.map(function (h) { return h.id === id ? habit : h; }),
        log: log
      }),
      habit: habit,
      error: null
    };
  }

  function archiveHabit(state, id, onDateKey) {
    const current = state && Array.isArray(state.habits) ? state.habits : [];
    const existing = getHabit(current, id);
    if (!existing || habitArchivedOn(existing)) return state;
    let date = validKey(onDateKey) ? onDateKey : dateKey(new Date());
    const start = habitStart(existing);
    if (start && date < start) date = start;
    const habit = Object.assign({}, existing, { archivedOn: date });
    return Object.assign({}, state, { habits: current.map(function (h) { return h.id === id ? habit : h; }) });
  }

  /* Restoring adds per-habit pause rows for the archived gap, so those neutral days stay
     excluded while the pre-archive history remains counted. */
  function restoreHabit(state, id, onDateKey) {
    const current = state && Array.isArray(state.habits) ? state.habits : [];
    const existing = getHabit(current, id);
    const archivedKey = habitArchivedOn(existing);
    if (!existing || !archivedKey) return state;
    const restoreKey = validKey(onDateKey) ? onDateKey : dateKey(new Date());
    const archiveDate = parseKey(archivedKey);
    const restoreDate = parseKey(restoreKey);
    const pauses = Array.isArray(state.pauses) ? state.pauses.slice() : [];
    if (restoreDate.getTime() > archiveDate.getTime()) {
      const seen = new Set(pauses.map(function (p) { return p.date + '|' + p.habitId; }));
      for (let d = archiveDate; d.getTime() < restoreDate.getTime(); d = addDays(d, 1)) {
        const key = dateKey(d);
        if (seen.has(key + '|' + id)) continue;
        if (pauses.length >= MAX_PAUSE_ROWS) break;
        pauses.push({ date: key, habitId: id });
        seen.add(key + '|' + id);
      }
    }
    const habit = Object.assign({}, existing, { archivedOn: '' });
    return Object.assign({}, state, {
      habits: current.map(function (h) { return h.id === id ? habit : h; }),
      pauses: pauses
    });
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
    const pauses = (Array.isArray(state.pauses) ? state.pauses : []).filter(function (p) { return !(p.habitId === id); });
    return Object.assign({}, state, { habits: habits, log: log, pauses: pauses });
  }

  function reorderHabit(state, id, delta) {
    const current = state && Array.isArray(state.habits) ? state.habits : [];
    const idx = current.findIndex(function (h) { return h.id === id; });
    if (idx < 0) return state;
    const dir = delta < 0 ? -1 : 1;
    const archived = !!habitArchivedOn(current[idx]);
    let j = idx + dir;
    while (j >= 0 && j < current.length && (!!habitArchivedOn(current[j])) !== archived) j += dir;
    if (j < 0 || j >= current.length) return state;
    const habits = current.slice();
    const tmp = habits[idx]; habits[idx] = habits[j]; habits[j] = tmp;
    return Object.assign({}, state, { habits: habits });
  }

  /* Toggle pauses for a date range. habitId '*' means all habits; when clearing with '*',
     every pause in the range is removed. Returns the same state for invalid/too-long ranges. */
  function setPauses(state, fromKey, toKey, habitId, enabled) {
    const from = parseKey(fromKey);
    const to = parseKey(toKey);
    if (!from || !to || from.getTime() > to.getTime()) return state;
    const scope = habitId === undefined || habitId === null || habitId === '' ? PAUSE_ALL : String(habitId);
    if (scope !== PAUSE_ALL && !getHabit(state.habits, scope)) return state;
    if (daysBetween(from, to) + 1 > MAX_PAUSE_RANGE_DAYS) return state;
    const set = new Map();
    (Array.isArray(state.pauses) ? state.pauses : []).forEach(function (p) { set.set(p.date + '|' + p.habitId, { date: p.date, habitId: p.habitId }); });
    for (let d = from; d.getTime() <= to.getTime(); d = addDays(d, 1)) {
      const key = dateKey(d);
      if (enabled) {
        const id = key + '|' + scope;
        if (!set.has(id) && set.size >= MAX_PAUSE_ROWS) continue;
        set.set(id, { date: key, habitId: scope });
      } else if (scope === PAUSE_ALL) {
        Array.from(set.keys()).forEach(function (k) { if (k.indexOf(key + '|') === 0) set.delete(k); });
      } else {
        set.delete(key + '|' + scope);
      }
    }
    const pauses = Array.from(set.values()).sort(function (a, b) {
      return a.date === b.date ? a.habitId.localeCompare(b.habitId) : a.date.localeCompare(b.date);
    });
    return Object.assign({}, state, { pauses: pauses });
  }

  function withNote(state, key, text) {
    if (!validKey(key)) return state;
    const notes = Object.assign({}, state.notes || {});
    const clean = typeof text === 'string' ? text.trim().slice(0, MAX_NOTE_TEXT) : '';
    if (clean) notes[key] = clean; else delete notes[key];
    return Object.assign({}, state, { notes: notes });
  }

  /* ---------- storage sanitising / migration ---------- */

  function cleanHabit(raw, usedIds, index, fallbackStartDate) {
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
    const startDate = validKey(raw.startDate) ? raw.startDate : (validKey(raw.start_date) ? raw.start_date : fallbackStartDate);
    let archivedOn = validKey(raw.archivedOn) ? raw.archivedOn : (validKey(raw.archived_on) ? raw.archived_on : '');
    if (archivedOn && startDate && archivedOn < startDate) archivedOn = startDate;
    const days = normalizeDays(raw.days) || DEFAULT_DAYS;
    return { id: id, name: name, note: note, target: target, step: step, unit: unit, color: color, startDate: startDate, archivedOn: archivedOn, days: days };
  }

  /* options.defaultStartDate is supplied by the server (account creation date) so old habits
     without a start date keep their historical stats instead of suddenly starting today. */
  function sanitizeState(raw, options) {
    const opts = options && typeof options === 'object' ? options : {};
    const out = { habits: [], log: {}, todos: [], pauses: [], notes: {} };
    if (!raw || typeof raw !== 'object') {
      const start = validKey(opts.defaultStartDate) ? opts.defaultStartDate : dateKey(new Date());
      out.habits = defaultHabits(start);
      return out;
    }

    const logKeys = raw.log && typeof raw.log === 'object' && !Array.isArray(raw.log)
      ? Object.keys(raw.log).filter(validKey).sort()
      : [];
    const fallbackStart = validKey(opts.defaultStartDate)
      ? opts.defaultStartDate
      : (logKeys.length ? logKeys[0] : dateKey(new Date()));

    if (Array.isArray(raw.habits)) {
      const used = new Set();
      raw.habits.slice(0, MAX_HABITS * 2).forEach(function (rh, i) {
        if (out.habits.length >= MAX_HABITS) return;
        const h = cleanHabit(rh, used, i, fallbackStart);
        if (h) out.habits.push(h);
      });
      // An intentionally empty habit list stays empty; only an array of corrupt rows
      // (rows existed, none valid) falls back to the default five. A missing habits.csv
      // means a brand-new/legacy store and gets the defaults too (handled in the else).
      if (raw.habits.length > 0 && out.habits.length === 0) out.habits = defaultHabits(fallbackStart);
    } else {
      out.habits = defaultHabits(fallbackStart);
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

    if (Array.isArray(raw.pauses)) {
      const seen = new Set();
      raw.pauses.slice(0, MAX_PAUSE_ROWS * 2).forEach(function (p) {
        if (out.pauses.length >= MAX_PAUSE_ROWS || !p || typeof p !== 'object') return;
        if (!validKey(p.date)) return;
        const hid = typeof p.habitId === 'string' ? p.habitId : (typeof p.habit_id === 'string' ? p.habit_id : '');
        if (hid !== PAUSE_ALL && !getHabit(out.habits, hid)) return;
        const k = p.date + '|' + hid;
        if (seen.has(k)) return;
        seen.add(k);
        out.pauses.push({ date: p.date, habitId: hid });
      });
    }

    if (raw.notes && typeof raw.notes === 'object' && !Array.isArray(raw.notes)) {
      Object.keys(raw.notes).slice(0, MAX_NOTES).forEach(function (k) {
        if (!validKey(k) || typeof raw.notes[k] !== 'string') return;
        const clean = raw.notes[k].trim().slice(0, MAX_NOTE_TEXT);
        if (clean) out.notes[k] = clean;
      });
    }

    return out;
  }

  return {
    DEFAULT_HABITS: DEFAULT_HABITS,
    defaultHabits: defaultHabits,
    STORAGE_KEY: STORAGE_KEY,
    DEFAULT_DAYS: DEFAULT_DAYS,
    PAUSE_ALL: PAUSE_ALL,
    MAX_HABITS: MAX_HABITS,
    MAX_HABIT_NAME: MAX_HABIT_NAME,
    MAX_UNIT_LEN: MAX_UNIT_LEN,
    MAX_TARGET: MAX_TARGET,
    MAX_TODOS: MAX_TODOS,
    MAX_TODO_LEN: MAX_TODO_LEN,
    MAX_PAUSE_ROWS: MAX_PAUSE_ROWS,
    MAX_PAUSE_RANGE_DAYS: MAX_PAUSE_RANGE_DAYS,
    MAX_NOTE_TEXT: MAX_NOTE_TEXT,
    dateKey: dateKey,
    today: today,
    parseKey: parseKey,
    addDays: addDays,
    isColorToken: isColorToken,
    isHexColor: isHexColor,
    normalizeColor: normalizeColor,
    normalizeDays: normalizeDays,
    habitDays: habitDays,
    habitStart: habitStart,
    habitArchivedOn: habitArchivedOn,
    weekdayIndex: weekdayIndex,
    habitStartedOn: habitStartedOn,
    habitActiveOn: habitActiveOn,
    habitScheduledOn: habitScheduledOn,
    isHabitPaused: isHabitPaused,
    isHabitRequiredOn: isHabitRequiredOn,
    requiredHabitsOn: requiredHabitsOn,
    activeHabitsOn: activeHabitsOn,
    getHabit: getHabit,
    autoNote: autoNote,
    valueOn: valueOn,
    isDoneOn: isDoneOn,
    doneIdsOn: doneIdsOn,
    countDoneOn: countDoneOn,
    daySummary: daySummary,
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
    updateHabit: updateHabit,
    archiveHabit: archiveHabit,
    restoreHabit: restoreHabit,
    removeHabit: removeHabit,
    reorderHabit: reorderHabit,
    setPauses: setPauses,
    withNote: withNote,
    sanitizeState: sanitizeState
  };
});
