const test = require('node:test');
const assert = require('node:assert/strict');
const H = require('../habits.js');

const NOW = new Date(2026, 11, 29, 9, 30); // Tuesday, 29 Dec 2026 (local)

function defaultHabits() { return H.defaultHabits(); }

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
  const ok = H.addHabit(before, { id: 'water', name: '  Drink   water ', target: '8', step: '', unit: ' glasses ', color: '#7AA2F7' });
  assert.equal(ok.error, null);
  assert.deepEqual(ok.habit, { id: 'water', name: 'Drink water', note: '8 glasses / day', target: 8, step: 1, unit: 'glasses', color: '#7aa2f7' });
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
  assert.equal(s.series[0].ratio, 0);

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
