const test = require('node:test');
const assert = require('node:assert/strict');
const H = require('../habits.js');

const NOW = new Date(2026, 11, 29, 9, 30); // Tuesday, 29 Dec 2026 (local)

function defaultHabits(startDate) { return H.defaultHabits(startDate); }

function fullDay() {
  return { reading: 1, journalling: 1, skipping: 1000, assignments: 120, studying: 120 };
}

function waterHabit(extra) {
  return Object.assign({ id: 'water', name: 'Drink water', note: '8 glasses / day', target: 8, step: 1, unit: 'glasses', color: '#7aa2f7' }, extra || {});
}

function stateWith(log, habits, todos) {
  return { habits: habits || defaultHabits(), log: log || {}, todos: todos || [] };
}

test('date keys stay on local calendar days across boundaries', () => {
  assert.equal(H.dateKey(NOW), '2026-12-29');
  assert.equal(H.dateKey(H.addDays(new Date(2026, 11, 31, 12), 1)), '2027-01-01');
  assert.equal(H.dateKey(H.addDays(new Date(2026, 2, 1, 12), -1)), '2026-02-28');
  assert.equal(H.parseKey('2026-02-30'), null);
  assert.equal(H.parseKey('29-12-2026'), null);
  assert.equal(H.dateKey(H.today(NOW)), '2026-12-29');
});

test('the starting five carry theme colour tokens and expected targets', () => {
  assert.equal(H.DEFAULT_HABITS.length, 5);
  assert.deepEqual(H.DEFAULT_HABITS.map(h => h.color), ['h1', 'h2', 'h3', 'h4', 'h5']);
  assert.deepEqual(H.DEFAULT_HABITS.map(h => h.target), [1, 1, 1000, 120, 120]);
  const copy = H.defaultHabits();
  copy[0].name = 'Changed';
  assert.equal(H.DEFAULT_HABITS[0].name, 'Reading'); // fresh copies, frozen master
});

test('overall streak counts back from yesterday while today is still open', () => {
  const habits = defaultHabits();
  const log = { '2026-12-26': fullDay(), '2026-12-27': fullDay(), '2026-12-28': fullDay() };
  assert.equal(H.overallStreak(habits, log, NOW), 3); // today incomplete must not reset the run
  log['2026-12-29'] = fullDay();
  assert.equal(H.overallStreak(habits, log, NOW), 4);
});

test('missing yesterday breaks the streak until today is completed', () => {
  const habits = defaultHabits();
  const log = { '2026-12-27': fullDay() };
  assert.equal(H.overallStreak(habits, log, NOW), 0);
  log['2026-12-29'] = fullDay();
  assert.equal(H.overallStreak(habits, log, NOW), 1);
});

test('a day counts toward the streak only when every active habit is done', () => {
  const habits = defaultHabits();
  const almost = fullDay();
  delete almost.studying;
  const log = { '2026-12-27': fullDay(), '2026-12-28': almost };
  assert.equal(H.overallStreak(habits, log, NOW), 0);
  assert.equal(H.allDoneOn(habits, log, '2026-12-28'), false);

  // Same log, but without Studying: the remaining four are all done.
  const four = habits.filter(h => h.id !== 'studying');
  assert.equal(H.allDoneOn(four, log, '2026-12-28'), true);
  assert.equal(H.overallStreak(four, log, NOW), 2); // Dec 27 and Dec 28 now both count
});

test('custom habits join the streak rule and their own progress', () => {
  const habits = defaultHabits().concat([waterHabit()]);
  const log = {
    '2026-12-27': fullDay(),
    '2026-12-28': Object.assign(fullDay(), { water: 8 }),
    '2026-12-29': Object.assign(fullDay(), { water: 5 })
  };
  assert.equal(H.overallStreak(habits, log, NOW), 1); // yesterday was complete, today still open
  assert.equal(H.habitStreak(habits, log, 'water', NOW), 1); // 5/8 today is partial, yesterday counts
  assert.equal(H.valueOn(habits, log, '2026-12-29', 'water'), 5);
  log['2026-12-29'].water = 8;
  assert.equal(H.overallStreak(habits, log, NOW), 2);
  assert.equal(H.habitStreak(habits, log, 'water', NOW), 2);
});

test('habit streaks ignore partial progress and use the same today grace rule', () => {
  const habits = defaultHabits();
  const log = {
    '2026-12-27': fullDay(),
    '2026-12-28': fullDay(),
    '2026-12-29': { skipping: 900 }
  };
  assert.equal(H.habitStreak(habits, log, 'skipping', NOW), 2);
  assert.equal(H.habitStreak(habits, log, 'reading', NOW), 2);
  log['2026-12-29'].skipping = 1000;
  assert.equal(H.habitStreak(habits, log, 'skipping', NOW), 3);
  assert.equal(H.habitStreak(habits, log, 'studying', NOW), 2);
  assert.equal(H.habitStreak(habits, log, 'nope', NOW), 0);
});

test('best streak is the longest run of complete days anywhere in the log', () => {
  const habits = defaultHabits();
  const log = {};
  ['2026-12-20', '2026-12-21', '2026-12-22', '2026-12-24', '2026-12-25', '2026-12-26', '2026-12-27', '2026-12-28']
    .forEach(k => { log[k] = fullDay(); });
  assert.equal(H.bestOverallStreak(habits, log), 5);
  assert.equal(H.bestOverallStreak(habits, {}), 0);
});

test('withHabitValue clamps, never mutates, and prunes empty days', () => {
  const habits = defaultHabits().concat([waterHabit()]);
  const before = stateWith({ '2026-12-28': fullDay() }, habits);
  const over = H.withHabitValue(before, '2026-12-29', 'skipping', 1500);
  assert.equal(over.log['2026-12-29'].skipping, 1000);
  assert.equal(before.log['2026-12-29'], undefined);
  assert.equal(over.todos, before.todos);

  const custom = H.withHabitValue(over, '2026-12-29', 'water', 12);
  assert.equal(custom.log['2026-12-29'].water, 8);
  const under = H.withHabitValue(custom, '2026-12-29', 'water', -3);
  assert.equal(under.log['2026-12-29'].water, undefined);
  assert.equal(under.log['2026-12-29'].skipping, 1000);

  const binary = H.withHabitValue(before, '2026-12-29', 'reading', 1);
  assert.equal(binary.log['2026-12-29'].reading, 1);
  const undone = H.withHabitValue(binary, '2026-12-29', 'reading', 0);
  assert.equal(undone.log['2026-12-29'], undefined);

  assert.equal(H.withHabitValue(before, 'not-a-date', 'reading', 1), before);
  assert.equal(H.withHabitValue(before, '2026-12-29', 'nope', 1), before);
});

test('rangeStats totals per habit, daily series, and a rolling 7-day average', () => {
  const habits = defaultHabits();
  const log = { '2026-12-27': fullDay(), '2026-12-28': fullDay(), '2026-12-29': fullDay() };
  const s = H.rangeStats(habits, log, 14, NOW);
  assert.equal(s.days, 14);
  assert.equal(s.series.length, 14);
  assert.equal(s.series[0].key, '2026-12-16');
  assert.equal(s.series[13].key, '2026-12-29');
  assert.equal(s.totalDone, 15);
  assert.equal(s.possible, 70);
  assert.equal(s.totalDone / s.possible, s.rate);
  assert.equal(s.perHabit.reading.doneDays, 3);
  assert.equal(s.perHabit.studying.frac, 3 / 14);
  assert.equal(s.series[13].ratio, 1);
  assert.equal(s.series[12].ratio, 1);
  assert.equal(s.series[10].ratio, 0);
  assert.ok(Math.abs(s.series[13].rolling - 15 / 35) < 1e-9);
  assert.equal(s.series[0].rolling, 0);
});

test('rangeStats includes custom habits in possible check-ins and averages', () => {
  const habits = defaultHabits().concat([waterHabit()]);
  const log = {
    '2026-12-27': Object.assign(fullDay(), { water: 8 }),
    '2026-12-28': fullDay(),
    '2026-12-29': Object.assign(fullDay(), { water: 8 })
  };
  const s = H.rangeStats(habits, log, 14, NOW);
  assert.equal(s.possible, 84);
  assert.equal(s.totalDone, 17);
  assert.equal(s.perHabit.water.doneDays, 2);
  assert.equal(s.series[13].ratio, 1); // 6/6 on the 29th
  assert.equal(s.series[12].ratio, 5 / 6); // 5/6 on the 28th
  assert.equal(s.series[11].ratio, 1); // 6/6 on the 27th
  assert.ok(Math.abs(s.series[13].rolling - 17 / 42) < 1e-9);
});

test('lifetimeStats counts every day since tracking started, including missed days', () => {
  const habits = defaultHabits();
  const log = {
    '2026-12-27': fullDay(),
    '2026-12-28': fullDay(),
    '2026-12-29': { reading: 1 }
  };
  const s = H.lifetimeStats(habits, log, '2026-12-25', NOW);
  assert.equal(s.days, 5); // Dec 25..29 inclusive, even though the first log is Dec 27
  assert.equal(s.startKey, '2026-12-25');
  assert.equal(s.endKey, '2026-12-29');
  assert.equal(s.possible, 25);
  assert.equal(s.totalDone, 11);
  assert.equal(s.rate, 11 / 25);
  assert.equal(s.series.length, 5);
  assert.equal(s.series[0].key, '2026-12-25');
  assert.equal(s.series[0].ratio, 0);
  assert.equal(s.series[1].ratio, 0);
  assert.equal(s.series[2].ratio, 1);
  assert.equal(s.series[4].ratio, 0.2);
  assert.equal(s.perHabit.reading.doneDays, 3);
  assert.equal(s.perHabit.studying.doneDays, 2);
  assert.equal(s.perHabit.studying.frac, 2 / 5);
});

test('lifetimeStats accepts a Date, falls back to the earliest log, clamps future starts and handles one day', () => {
  const habits = defaultHabits();
  const log = { '2026-12-27': fullDay(), '2026-12-29': fullDay() };
  const byDate = H.lifetimeStats(habits, log, new Date(2026, 11, 26, 15, 0), NOW);
  assert.equal(byDate.days, 4); // Dec 26..29
  assert.equal(byDate.startKey, '2026-12-26');
  assert.equal(byDate.rate, 10 / 20);

  const fallback = H.lifetimeStats(habits, log, undefined, NOW);
  assert.equal(fallback.startKey, '2026-12-27');
  assert.equal(fallback.days, 3);
  assert.equal(H.lifetimeStats(habits, log, 'not-a-date', NOW).startKey, '2026-12-27');

  const future = H.lifetimeStats(habits, log, '2027-01-05', NOW);
  assert.equal(future.startKey, '2026-12-29');
  assert.equal(future.days, 1);
  assert.equal(future.rate, 1);

  const empty = H.lifetimeStats(habits, {}, undefined, NOW);
  assert.equal(empty.days, 1);
  assert.equal(empty.rate, 0);
  assert.equal(empty.series.length, 1);
});

test('monthData builds a Monday-first grid, marks today, and summarises to date', () => {
  const habits = defaultHabits();
  const almost = fullDay();
  delete almost.studying;
  const log = { '2026-12-27': fullDay(), '2026-12-28': fullDay(), '2026-12-29': almost };
  const m = H.monthData(habits, log, 2026, 11, NOW);
  assert.equal(m.cells.length, 35);
  assert.equal(m.weeks, 5);
  assert.equal(m.cells[0].day, 30); // Nov 30 leads the Monday-first row
  assert.equal(m.cells[0].inMonth, false);
  assert.equal(m.cells[1].day, 1);
  assert.equal(m.cells[1].inMonth, true);
  const todayCell = m.cells.find(c => c.isToday);
  assert.equal(todayCell.day, 29);
  assert.equal(todayCell.doneIds.length, 4);
  assert.equal(todayCell.perfect, false);
  assert.equal(m.cells.find(c => c.day === 28 && c.inMonth).perfect, true);
  assert.equal(m.cells.find(c => c.day === 30 && c.inMonth).isFuture, true);
  assert.equal(m.perfect, 2);
  assert.equal(m.consideredDays, 29);
  assert.equal(m.rate, 14 / (29 * 5));

  const future = H.monthData(habits, log, 2027, 0, NOW); // Jan 2027
  assert.equal(future.consideredDays, 0);
  assert.equal(future.rate, 0);
});

test('monthData marks a day perfect only when custom habits are done too', () => {
  const habits = defaultHabits().concat([waterHabit()]);
  const log = {
    '2026-12-27': fullDay(),
    '2026-12-28': Object.assign(fullDay(), { water: 8 }),
    '2026-12-29': Object.assign(fullDay(), { water: 3 })
  };
  const m = H.monthData(habits, log, 2026, 11, NOW);
  assert.equal(m.cells.find(c => c.day === 28).perfect, true);
  assert.equal(m.cells.find(c => c.day === 27).perfect, false);
  assert.equal(m.cells.find(c => c.day === 29).perfect, false);
  assert.equal(m.cells.find(c => c.day === 29).doneIds.length, 5);
  assert.equal(m.cells.find(c => c.day === 29).doneIds.includes('water'), false);
  assert.equal(m.perfect, 1);
  assert.equal(m.rate, (5 + 6 + 5) / (29 * 6));
});

test('addHabit validates input, normalises it, and appends without mutating', () => {
  const before = stateWith({}, defaultHabits());
  const ok = H.addHabit(before, { id: 'water', name: '  Drink   water ', target: '8', step: '', unit: ' glasses ', color: '#7AA2F7', startDate: '2026-12-24' });
  assert.equal(ok.error, null);
  assert.deepEqual(ok.habit, { id: 'water', name: 'Drink water', note: '8 glasses / day', target: 8, step: 1, unit: 'glasses', color: '#7aa2f7', startDate: '2026-12-24', archivedOn: '', days: '1111111' });
  assert.equal(before.habits.length, 5);
  assert.equal(ok.state.habits.length, 6);
  assert.equal(ok.state.habits[5].id, 'water');

  // target 1 is a daily check; step is forced to 1
  const check = H.addHabit(before, { name: 'Meditate', target: 1, step: 99, color: '#b48ead' });
  assert.equal(check.error, null);
  assert.equal(check.habit.step, 1);
  assert.equal(check.habit.note, 'daily check');
  assert.match(check.habit.id, /^[a-z0-9]+$/i);

  const withUnit = H.addHabit(before, { name: 'Skincare', target: 1, unit: 'routine', color: 'h2' });
  assert.equal(withUnit.habit.note, '1 routine / day');
  assert.equal(withUnit.habit.color, 'h2');

  const numeric = H.addHabit(before, { name: 'Push-ups', target: 30, step: 5, color: '#e78a4e' });
  assert.equal(numeric.habit.note, '30 / day');
  assert.equal(numeric.habit.step, 5);

  // A colliding id is regenerated rather than rejected.
  const dupId = H.addHabit(before, { name: 'Another', target: 2, color: '#e78a4e', id: 'reading' });
  assert.equal(dupId.error, null);
  assert.notEqual(dupId.habit.id, 'reading');
});

test('addHabit rejects bad names, duplicates, targets, steps, units, colours and overflow', () => {
  const base = stateWith({}, defaultHabits());
  assert.match(H.addHabit(base, { name: '   ', target: 1, color: '#7aa2f7' }).error, /name/i);
  assert.match(H.addHabit(base, { name: 'reading', target: 1, color: '#7aa2f7' }).error, /already exists/i);
  for (const target of [0, -2, 1.5, 100001, 'abc', '', null]) {
    assert.match(H.addHabit(base, { name: 'Valid', target, color: '#7aa2f7' }).error, /target/i, 'target ' + JSON.stringify(target));
  }
  assert.match(H.addHabit(base, { name: 'Valid', target: 5, step: 0, color: '#7aa2f7' }).error, /step/i);
  assert.match(H.addHabit(base, { name: 'Valid', target: 5, step: 1.5, color: '#7aa2f7' }).error, /step/i);
  assert.match(H.addHabit(base, { name: 'Valid', target: 5, step: 6, color: '#7aa2f7' }).error, /step/i);
  assert.match(H.addHabit(base, { name: 'Valid', target: 5, unit: 'x'.repeat(13), color: '#7aa2f7' }).error, /unit/i);
  assert.match(H.addHabit(base, { name: 'Valid', target: 5, color: 'red' }).error, /colour/i);
  assert.match(H.addHabit(base, { name: 'Valid', target: 5, color: '#12345' }).error, /colour/i);

  const full = stateWith({}, defaultHabits().concat(Array.from({ length: H.MAX_HABITS - 5 }, (_, i) => waterHabit({ id: 'h' + i, name: 'Habit ' + i }))));
  assert.equal(full.habits.length, H.MAX_HABITS);
  assert.match(H.addHabit(full, { name: 'One more', target: 2, color: '#7aa2f7' }).error, /limit/i);
});

test('removeHabit drops the habit and its history, including the last remaining habit', () => {
  const habits = defaultHabits().concat([waterHabit()]);
  const log = {
    '2026-12-27': Object.assign(fullDay(), { water: 8 }),
    '2026-12-28': fullDay(),
    '2026-12-29': { water: 8 }
  };
  const before = stateWith(log, habits);
  const removed = H.removeHabit(before, 'water');
  assert.equal(removed.habits.length, 5);
  assert.equal(H.getHabit(removed.habits, 'water'), null);
  assert.equal(removed.log['2026-12-27'].water, undefined);
  assert.equal(removed.log['2026-12-27'].reading, 1);
  assert.equal(removed.log['2026-12-29'], undefined); // only-water day is pruned
  assert.equal(before.log['2026-12-29'].water, 8); // input untouched
  assert.equal(H.overallStreak(removed.habits, removed.log, NOW), 2); // Dec 27 and Dec 28 now count

  const four = H.removeHabit(removed, 'studying');
  assert.equal(H.overallStreak(four.habits, four.log, NOW), 2); // both days stay complete for the remaining four
  assert.equal(four.log['2026-12-28'].studying, undefined);

  assert.equal(H.removeHabit(four, 'missing'), four);
  const one = stateWith({
    '2026-12-27': { water: 8 },
    '2026-12-28': { water: 4 },
    '2026-12-29': { water: 8 }
  }, [waterHabit()], [{ id: 't1', text: 'keep me', done: false, createdAt: 1 }]);
  const empty = H.removeHabit(one, 'water');
  assert.equal(empty.habits.length, 0);
  assert.deepEqual(empty.log, {});
  assert.deepEqual(empty.todos, one.todos); // to-dos survive removing every habit
  assert.equal(H.overallStreak(empty.habits, empty.log, NOW), 0);
  assert.equal(H.bestOverallStreak(empty.habits, empty.log), 0);
});

test('zero habits is a valid state: stats stay zero and adding starts fresh', () => {
  const habits = [];
  const log = {};
  assert.equal(H.allDoneOn(habits, log, '2026-12-29'), false);
  assert.equal(H.overallStreak(habits, log, NOW), 0);
  assert.equal(H.bestOverallStreak(habits, log), 0);

  const s = H.lifetimeStats(habits, log, '2026-12-27', NOW);
  assert.equal(s.days, 3);
  assert.equal(s.possible, 0);
  assert.equal(s.rate, 0);
  assert.equal(s.totalDone, 0);
  assert.deepEqual(s.perHabit, {});
  assert.equal(s.series.length, 3);
  assert.equal(s.series[0].ratio, null);
  assert.equal(s.series[0].rolling, null);

  const m = H.monthData(habits, log, 2026, 11, NOW);
  assert.equal(m.perfect, 0);
  assert.equal(m.rate, 0);
  assert.equal(m.cells.every((c) => c.doneIds.length === 0 && c.perfect === false), true);

  assert.deepEqual(H.buildStreakRows(habits, log, '2026-12-29'), [
    { as_of: '2026-12-29', scope: 'overall', habit_id: '', name: 'All habits', current_streak: 0, best_streak: 0, total_days_done: 0 }
  ]);

  const clean = H.sanitizeState({ habits: [], log: { '2026-12-29': { ghost: 1 }, bad: { x: 1 } }, todos: [] });
  assert.equal(clean.habits.length, 0); // empty array is preserved, not replaced with defaults
  assert.deepEqual(clean.log, {});

  const added = H.addHabit(clean, { id: 'fresh', name: 'Fresh start', target: 2, color: '#7aa2f7' });
  assert.equal(added.error, null);
  assert.equal(added.state.habits.length, 1);
  assert.equal(added.state.habits[0].id, 'fresh');
});

test('buildStreakRows summarises overall and per-habit streaks for streaks.csv', () => {
  const habits = defaultHabits().concat([waterHabit()]);
  const log = {
    '2026-12-27': Object.assign(fullDay(), { water: 8 }),
    '2026-12-28': fullDay(),
    '2026-12-29': Object.assign(fullDay(), { water: 8 })
  };
  const rows = H.buildStreakRows(habits, log, '2026-12-29');
  assert.equal(rows.length, habits.length + 1);
  assert.deepEqual(rows[0], { as_of: '2026-12-29', scope: 'overall', habit_id: '', name: 'All habits', current_streak: 1, best_streak: 1, total_days_done: 2 });
  const reading = rows.find(r => r.habit_id === 'reading');
  assert.deepEqual(reading, { as_of: '2026-12-29', scope: 'habit', habit_id: 'reading', name: 'Reading', current_streak: 3, best_streak: 3, total_days_done: 3 });
  const water = rows.find(r => r.habit_id === 'water');
  assert.deepEqual(water, { as_of: '2026-12-29', scope: 'habit', habit_id: 'water', name: 'Drink water', current_streak: 1, best_streak: 1, total_days_done: 2 });
  assert.equal(H.habitBestStreak(habits, log, 'water'), 1);
  assert.equal(H.habitBestStreak(habits, log, 'reading'), 3);

  // Without today's water entry the current streak reads from yesterday and is still 1;
  // add a four-day run earlier to prove best_streak differs from current_streak.
  const runLog = { '2026-12-01': fullDay(), '2026-12-02': fullDay(), '2026-12-03': fullDay(), '2026-12-04': fullDay() };
  const runRows = H.buildStreakRows(defaultHabits(), runLog, '2026-12-29');
  assert.equal(runRows[0].current_streak, 0);
  assert.equal(runRows[0].best_streak, 4);
  assert.equal(runRows[0].total_days_done, 4);
  assert.equal(runRows[0].as_of, '2026-12-29');
});

function gymHabit(extra) {
  return Object.assign({ id: 'gym', name: 'Gym', note: '1 session / day', target: 1, step: 1, unit: '', color: '#7aa2f7', startDate: '2026-12-28', archivedOn: '', days: '1010100' }, extra || {}); // Mon/Wed/Fri
}

test('habits only count from startDate, on scheduled weekdays, and outside pauses', () => {
  const habits = defaultHabits('2026-12-25');
  const water = { id: 'water', name: 'Water', note: '', target: 8, step: 1, unit: '', color: '#7aa2f7', startDate: '2026-12-27', archivedOn: '', days: '1010100' };
  const list = habits.concat([water]);
  assert.equal(H.habitStartedOn(habits[0], '2026-12-24'), false);
  assert.equal(H.habitStartedOn(habits[0], '2026-12-25'), true);
  assert.equal(H.requiredHabitsOn(list, [], '2026-12-26').length, 5); // water hasn't started yet
  assert.equal(H.requiredHabitsOn(list, [], '2026-12-28').length, 6); // Monday: water due
  assert.equal(H.requiredHabitsOn(list, [], '2026-12-29').length, 5); // Tuesday: water off-schedule
  assert.equal(H.isHabitRequiredOn(water, [], '2026-12-28'), true);
  assert.equal(H.isHabitRequiredOn(water, [], '2026-12-27'), false);
  assert.equal(H.isHabitRequiredOn(water, [], '2026-12-29'), false);

  const pauses = [{ date: '2026-12-28', habitId: 'water' }, { date: '2026-12-29', habitId: '*' }];
  assert.equal(H.isHabitRequiredOn(water, pauses, '2026-12-28'), false);
  assert.deepEqual(H.requiredHabitsOn(list, pauses, '2026-12-29'), []);
  const neutral = H.daySummary(list, {}, '2026-12-29', pauses);
  assert.equal(neutral.requiredCount, 0);
  assert.equal(neutral.ratio, null);
  assert.equal(neutral.complete, false);
  assert.equal(H.allDoneOn(list, {}, '2026-12-29', pauses), false); // neutral is not a perfect day

  // Archive removes future requiredness but keeps the habit and its history
  const archived = H.archiveHabit(stateWith({}, list), 'reading', '2026-12-28');
  assert.equal(archived.habits.length, 6);
  assert.equal(H.habitArchivedOn(H.getHabit(archived.habits, 'reading')), '2026-12-28');
  assert.equal(H.isHabitRequiredOn(H.getHabit(archived.habits, 'reading'), [], '2026-12-27'), true);
  assert.equal(H.isHabitRequiredOn(H.getHabit(archived.habits, 'reading'), [], '2026-12-28'), false);
  assert.equal(H.activeHabitsOn(archived.habits, '2026-12-28').some((h) => h.id === 'reading'), false);
  // Restoring pauses the archived gap and makes it required again from the restore date
  const restored = H.restoreHabit(archived, 'reading', '2026-12-29');
  assert.equal(H.habitArchivedOn(H.getHabit(restored.habits, 'reading')), '');
  assert.equal(H.isHabitRequiredOn(H.getHabit(restored.habits, 'reading'), restored.pauses, '2026-12-28'), false);
  assert.equal(H.isHabitRequiredOn(H.getHabit(restored.habits, 'reading'), restored.pauses, '2026-12-29'), true);
  assert.equal(H.isHabitRequiredOn(H.getHabit(restored.habits, 'reading'), restored.pauses, '2026-12-27'), true);
});

test('streaks skip neutral days (off-schedule, paused) and only break on missed required days', () => {
  const gym = [gymHabit()];
  const friday = new Date(2027, 0, 1, 12); // Fri 1 Jan 2027
  const both = { '2026-12-28': { gym: 1 }, '2026-12-30': { gym: 1 } };
  assert.equal(H.overallStreak(gym, both, friday), 2); // Fri today still open; Tue/Thu/Sat/Sun neutral
  assert.equal(H.habitStreak(gym, both, 'gym', friday), 2);
  const fridayDone = Object.assign({}, both, { '2027-01-01': { gym: 1 } });
  assert.equal(H.overallStreak(gym, fridayDone, friday), 3);
  assert.equal(H.habitBestStreak(gym, both, 'gym'), 2);

  // Missing Wednesday breaks the run; today's grace only covers the reference day
  const missedWed = { '2026-12-28': { gym: 1 }, '2027-01-01': { gym: 1 } };
  assert.equal(H.overallStreak(gym, missedWed, friday), 1);
  assert.equal(H.overallStreak(gym, { '2026-12-28': { gym: 1 } }, new Date(2026, 11, 30, 12)), 1); // Wed open -> Monday counts
  // Pausing Wednesday keeps Monday's run alive
  const pauseWed = [{ date: '2026-12-30', habitId: 'gym' }];
  assert.equal(H.overallStreak(gym, { '2026-12-28': { gym: 1 }, '2027-01-01': { gym: 1 } }, friday, pauseWed), 2);
  // Archived habit's current streak freezes at the day before archiving
  const archived = H.archiveHabit(stateWith({ '2026-12-28': { gym: 1 } }, gym), 'gym', '2026-12-29');
  assert.equal(H.habitStreak(archived.habits, archived.log, 'gym', friday, []), 1);
});

test('lifecycle-aware consistency counts only required habit-days as opportunities', () => {
  const defaults = defaultHabits('2026-12-25');
  const water = { id: 'water', name: 'Water', note: '', target: 8, step: 1, unit: '', color: '#7aa2f7', startDate: '2026-12-27', archivedOn: '', days: '1010100' }; // Mon/Wed/Fri
  const list = defaults.concat([water]);
  const log = {
    '2026-12-28': Object.assign(fullDay(), { water: 8 }), // Monday: defaults + water
    '2026-12-25': fullDay(),
    '2026-12-29': Object.assign(fullDay(), { water: 8 }) // Tuesday: water not required
  };
  const pauses = [{ date: '2026-12-29', habitId: '*' }];
  const s = H.lifetimeStats(list, log, '2026-12-25', NOW, pauses);
  assert.equal(s.days, 5); // Dec 25..29 calendar days
  // Required: Dec25 5 + Dec26 5 + Dec27 5 + Dec28 6 + Dec29 0 (paused) = 21
  assert.equal(s.possible, 21);
  // Done: Dec25 5 + Dec28 6; Dec29's log entries are ignored because the day is paused
  assert.equal(s.totalDone, 11);
  assert.equal(s.rate, 11 / 21);
  assert.equal(s.perHabit.water.requiredDays, 1);
  assert.equal(s.perHabit.water.doneDays, 1);
  assert.equal(s.perHabit.water.frac, 1);
  assert.equal(s.perHabit.reading.requiredDays, 4);
  assert.equal(s.perHabit.reading.doneDays, 2); // Dec25 and Dec28 only
  assert.equal(s.series[4].key, '2026-12-29');
  assert.equal(s.series[4].required, 0);
  assert.equal(s.series[4].ratio, null);
  assert.equal(s.series[3].required, 6);
  assert.equal(s.series[3].ratio, 1);
  assert.equal(s.series[2].required, 5); // Sunday: water active but not scheduled
  assert.equal(s.series[2].ratio, 0);

  const m = H.monthData(list, log, 2026, 11, NOW, pauses);
  assert.equal(m.cells.find((c) => c.day === 29).neutral, true);
  assert.equal(m.cells.find((c) => c.day === 29).perfect, false);
  assert.equal(m.cells.find((c) => c.day === 28).requiredIds.length, 6);
  assert.equal(m.cells.find((c) => c.day === 28).perfect, true);
  assert.equal(m.perfect, 2); // Dec 25 and Dec 28
  assert.equal(m.rate, 11 / 21); // same required/done totals over the elapsed month days
});

test('updateHabit edits fields, validates, clamps lowered targets, and keeps existing history', () => {
  let st = stateWith({ '2026-12-28': { water: 8 } }, defaultHabits('2026-12-25').concat([waterHabit({ startDate: '2026-12-26' })]));
  const lowered = H.updateHabit(st, 'water', { name: 'H2O', target: 4, step: 1, unit: 'glasses', color: '#12ab34', days: '1111100' });
  assert.equal(lowered.error, null);
  assert.equal(lowered.habit.name, 'H2O');
  assert.equal(lowered.habit.target, 4);
  assert.equal(lowered.habit.note, '4 glasses / day');
  assert.equal(lowered.habit.color, '#12ab34');
  assert.equal(lowered.habit.days, '1111100');
  assert.equal(lowered.habit.startDate, '2026-12-26'); // lifecycle preserved
  assert.equal(lowered.state.log['2026-12-28'].water, 4); // clamped to the new target
  assert.equal(st.log['2026-12-28'].water, 8); // input untouched
  // renaming without changing target/unit keeps the existing note
  const renamed = H.updateHabit(st, 'studying', { name: 'Revision', target: 120, step: 30, unit: 'min', color: 'h5', days: '1111111' });
  assert.equal(renamed.error, null);
  assert.equal(renamed.habit.note, 'focused study · 2 hrs');
  const backdated = H.updateHabit(st, 'water', { name: 'Water', target: 8, step: 1, unit: 'glasses', color: '#12ab34', startDate: '2026-12-20' });
  assert.equal(backdated.error, null);
  assert.equal(backdated.habit.startDate, '2026-12-20');
  assert.match(H.updateHabit(st, 'water', { name: 'Water', target: 8, color: '#12ab34', startDate: 'nope' }).error, /start date/i);

  assert.match(H.updateHabit(st, 'water', { name: 'reading', target: 8, color: '#12ab34' }).error, /already exists/i);
  assert.match(H.updateHabit(st, 'water', { name: 'X', target: 8, days: '0000000', color: '#12ab34' }).error, /at least one day/i);
  assert.match(H.updateHabit(st, 'water', { name: 'X', target: 5, step: 6, color: '#12ab34' }).error, /step/i);
  assert.match(H.updateHabit(st, 'missing', { name: 'X', target: 1, color: '#12ab34' }).error, /not found/i);
});

test('setPauses handles ranges (all or one habit), clearing rules and limits; withNote stores notes', () => {
  let st = stateWith({}, defaultHabits('2026-12-25'));
  st = H.setPauses(st, '2026-12-28', '2026-12-30', '*', true);
  assert.equal(st.pauses.length, 3);
  assert.deepEqual(st.pauses.map((p) => p.date + ':' + p.habitId), ['2026-12-28:*', '2026-12-29:*', '2026-12-30:*']);
  assert.equal(H.setPauses(st, '2026-12-28', '2026-12-30', '*', true).pauses.length, 3); // idempotent
  st = H.setPauses(st, '2026-12-29', '2026-12-29', 'reading', true);
  assert.equal(st.pauses.length, 4);
  // clearing '*' on Dec 29 removes every pause scope on that date
  st = H.setPauses(st, '2026-12-29', '2026-12-29', '*', false);
  assert.deepEqual(st.pauses.map((p) => p.date + ':' + p.habitId), ['2026-12-28:*', '2026-12-30:*']);
  st = H.setPauses(st, '2026-12-28', '2026-12-28', 'reading', true);
  st = H.setPauses(st, '2026-12-28', '2026-12-28', 'reading', false);
  assert.deepEqual(st.pauses.map((p) => p.date + ':' + p.habitId), ['2026-12-28:*', '2026-12-30:*']);
  assert.equal(H.setPauses(st, '2026-12-30', '2026-12-28', '*', true), st); // reversed range rejected
  assert.equal(H.setPauses(st, '2026-01-01', '2027-12-31', '*', true), st); // > 366 days rejected
  assert.equal(H.setPauses(st, '2026-12-28', '2026-12-28', 'missing', true), st);

  let noted = H.withNote(st, '2026-12-29', '  Felt great today  ');
  assert.deepEqual(noted.notes, { '2026-12-29': 'Felt great today' });
  noted = H.withNote(noted, '2026-12-29', '   ');
  assert.deepEqual(noted.notes, {});
  assert.equal(H.withNote(noted, 'not-a-date', 'x'), noted);
});

test('sanitizeState migrates old habits with a historical start date and sanitises pauses/notes', () => {
  const raw = {
    habits: [
      { id: 'reading', name: 'Reading', target: 1, color: 'h1', days: '1010100' },
      { id: 'water', name: 'Water', target: 8, color: '#7aa2f7', startDate: '2026-12-28', archivedOn: '2026-12-29' }
    ],
    log: { '2026-12-25': { reading: 1, water: 8 } },
    pauses: [
      { date: '2026-12-28', habitId: '*' },
      { date: '2026-12-28', habitId: 'water' },
      { date: '2026-12-27', habitId: 'ghost' },
      { date: 'bad', habitId: '*' }
    ],
    notes: { '2026-12-28': '  note one  ', 'bad': 'x', '2026-12-27': '   ' }
  };
  const clean = H.sanitizeState(raw, { defaultStartDate: '2026-12-24' });
  assert.equal(clean.habits[0].startDate, '2026-12-24'); // missing startDate gets the historical fallback, not today
  assert.equal(clean.habits[0].days, '1010100');
  assert.equal(clean.habits[1].startDate, '2026-12-28');
  assert.equal(clean.habits[1].archivedOn, '2026-12-29');
  assert.equal(clean.habits[1].days, '1111111');
  assert.equal(clean.habits.length, 2);
  assert.deepEqual(clean.pauses, [{ date: '2026-12-28', habitId: '*' }, { date: '2026-12-28', habitId: 'water' }]);
  assert.deepEqual(clean.notes, { '2026-12-28': 'note one' });
  const older = H.sanitizeState({ log: { '2026-12-20': { reading: 1 }, '2026-12-22': { reading: 1 } }, todos: [] });
  assert.equal(older.habits[0].startDate, '2026-12-20'); // falls back to earliest log when no defaultStartDate is supplied
});

test('sanitizeState survives malformed storage, migrates v1 data, and enforces caps', () => {
  // Legacy shape from the first release: no habits array.
  const legacy = H.sanitizeState({
    log: { '2026-12-29': { reading: 1, skipping: 1000 }, 'bad': { reading: 1 } },
    todos: [{ id: 'a', text: '  read chapter 3  ', done: true, createdAt: 42 }]
  });
  assert.deepEqual(legacy.habits.map(h => h.id), ['reading', 'journalling', 'skipping', 'assignments', 'studying']);
  assert.deepEqual(legacy.log, { '2026-12-29': { reading: 1, skipping: 1000 } });
  assert.equal(legacy.todos[0].text, 'read chapter 3');

  const raw = {
    habits: [
      { id: 'water', name: 'Drink water', target: 8, step: 3, unit: 'glasses', color: '#7AA2F7' },
      { id: 'water', name: 'Dup id', target: 2, color: 'h2' },
      { name: '', target: 3 },
      null,
      { id: 'reading2', name: 'Read more', target: 1, step: 9, color: 'not-a-colour' },
      { id: 'bad id!', name: 'Bad id', target: 'lots', step: 'x', color: '#abc' }
    ],
    log: {
      '2026-12-29': { water: 99, h2: 1, reading2: 5, ghost: 4, h1: 9 },
      '2026-12-28': { ghost: 4 },
      '2026-02-30': { water: 8 },
      'bad': { water: 8 }
    },
    todos: [
      null,
      { id: 'a', text: '  read chapter 3  ', done: true, createdAt: 42 },
      { id: 'a', text: 'duplicate id', done: 'yes' },
      { id: '', text: '' },
      { text: 'x'.repeat(300) }
    ]
  };
  const clean = H.sanitizeState(raw);
  assert.equal(clean.habits.length, 4);
  assert.equal(clean.habits[0].id, 'water');
  assert.equal(clean.habits[0].color, '#7aa2f7');
  assert.equal(clean.habits[0].target, 8);
  assert.equal(clean.habits[0].step, 3);
  assert.deepEqual(clean.habits.map(h => h.id), ['water', 'h2', 'reading2', 'h6']);
  assert.equal(clean.habits[2].name, 'Read more');
  assert.equal(clean.habits[2].target, 1);
  assert.equal(clean.habits[2].step, 1);
  assert.match(clean.habits[2].color, /^h[1-5]$/);
  assert.equal(clean.habits[3].target, 1); // non-numeric target falls back
  assert.equal(clean.habits[3].step, 1);
  assert.equal(clean.habits[3].note, 'daily check');
  assert.equal(new Set(clean.habits.map(h => h.id)).size, 4);

  assert.deepEqual(clean.log, { '2026-12-29': { water: 8, h2: 1, reading2: 1 } });
  assert.equal(clean.todos.length, 3);
  assert.deepEqual(clean.todos[0], { id: 'a', text: 'read chapter 3', done: true, createdAt: 42 });
  assert.notEqual(clean.todos[1].id, 'a');
  assert.equal(clean.todos[1].done, false);
  assert.equal(clean.todos[2].text.length, H.MAX_TODO_LEN);

  assert.equal(H.sanitizeState(null).habits.length, 5);
  assert.equal(H.sanitizeState({ habits: [] }).habits.length, 0);
  assert.equal(H.sanitizeState({ log: {}, todos: [] }).habits.length, 5); // missing habits list = legacy default
  assert.equal(H.sanitizeState({ habits: [{ name: '' }, null] }).habits.length, 5); // all rows corrupt -> recover defaults
  assert.equal(H.sanitizeState({ habits: Array.from({ length: 30 }, (_, i) => ({ id: 'h' + i, name: 'Habit ' + i, target: 1, color: '#7aa2f7' })) }).habits.length, H.MAX_HABITS);
});
