const test = require('node:test');
const assert = require('node:assert/strict');
const H = require('../habits.js');

const NOW = new Date(2026, 11, 29, 9, 30); // Tuesday, 29 Dec 2026 (local)

function fullDay() {
  return { reading: 1, journalling: 1, skipping: 1000, assignments: 120, studying: 120 };
}

test('date keys stay on local calendar days across boundaries', () => {
  assert.equal(H.dateKey(NOW), '2026-12-29');
  assert.equal(H.dateKey(H.addDays(new Date(2026, 11, 31, 12), 1)), '2027-01-01');
  assert.equal(H.dateKey(H.addDays(new Date(2026, 2, 1, 12), -1)), '2026-02-28');
  assert.equal(H.parseKey('2026-02-30'), null);
  assert.equal(H.parseKey('29-12-2026'), null);
  assert.equal(H.dateKey(H.today(NOW)), '2026-12-29');
});

test('overall streak counts back from yesterday while today is still open', () => {
  const log = { '2026-12-26': fullDay(), '2026-12-27': fullDay(), '2026-12-28': fullDay() };
  assert.equal(H.overallStreak(log, NOW), 3); // today incomplete must not reset the run
  log['2026-12-29'] = fullDay();
  assert.equal(H.overallStreak(log, NOW), 4);
});

test('missing yesterday breaks the streak until today is completed', () => {
  const log = { '2026-12-27': fullDay() };
  assert.equal(H.overallStreak(log, NOW), 0);
  log['2026-12-29'] = fullDay();
  assert.equal(H.overallStreak(log, NOW), 1);
});

test('a day counts toward the streak only when all five habits are done', () => {
  const almost = fullDay();
  delete almost.studying;
  const log = { '2026-12-27': fullDay(), '2026-12-28': almost };
  assert.equal(H.overallStreak(log, NOW), 0);
  log['2026-12-29'] = fullDay();
  assert.equal(H.overallStreak(log, NOW), 1);
});

test('habit streaks ignore partial progress and use the same today grace rule', () => {
  const log = {
    '2026-12-27': fullDay(),
    '2026-12-28': fullDay(),
    '2026-12-29': { skipping: 900 }
  };
  assert.equal(H.habitStreak(log, 'skipping', NOW), 2);
  assert.equal(H.habitStreak(log, 'reading', NOW), 2);
  log['2026-12-29'].skipping = 1000;
  assert.equal(H.habitStreak(log, 'skipping', NOW), 3);
  assert.equal(H.habitStreak(log, 'studying', NOW), 2);
});

test('best streak is the longest run of complete days anywhere in the log', () => {
  const log = {};
  ['2026-12-20', '2026-12-21', '2026-12-22', '2026-12-24', '2026-12-25', '2026-12-26', '2026-12-27', '2026-12-28']
    .forEach(k => { log[k] = fullDay(); });
  assert.equal(H.bestOverallStreak(log), 5);
  assert.equal(H.bestOverallStreak({}), 0);
});

test('withHabitValue clamps, never mutates, and prunes empty days', () => {
  const before = { log: { '2026-12-28': fullDay() }, todos: [] };
  const over = H.withHabitValue(before, '2026-12-29', 'skipping', 1500);
  assert.equal(over.log['2026-12-29'].skipping, 1000);
  assert.equal(before.log['2026-12-29'], undefined);
  assert.equal(over.todos, before.todos);

  const under = H.withHabitValue(over, '2026-12-29', 'skipping', -50);
  assert.equal(under.log['2026-12-29'], undefined);

  const binary = H.withHabitValue(before, '2026-12-29', 'reading', 1);
  assert.equal(binary.log['2026-12-29'].reading, 1);
  const undone = H.withHabitValue(binary, '2026-12-29', 'reading', 0);
  assert.equal(undone.log['2026-12-29'], undefined);

  assert.equal(H.withHabitValue(before, 'not-a-date', 'reading', 1), before);
  assert.equal(H.withHabitValue(before, '2026-12-29', 'nope', 1), before);
});

test('rangeStats totals per habit, daily series, and a rolling 7-day average', () => {
  const log = { '2026-12-27': fullDay(), '2026-12-28': fullDay(), '2026-12-29': fullDay() };
  const s = H.rangeStats(log, 14, NOW);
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

test('monthData builds a Monday-first grid, marks today, and summarises to date', () => {
  const almost = fullDay();
  delete almost.studying;
  const log = { '2026-12-27': fullDay(), '2026-12-28': fullDay(), '2026-12-29': almost };
  const m = H.monthData(log, 2026, 11, NOW);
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

  const future = H.monthData(log, 2027, 0, NOW); // Jan 2027
  assert.equal(future.consideredDays, 0);
  assert.equal(future.rate, 0);
});

test('sanitizeState survives malformed storage and enforces caps', () => {
  const raw = {
    log: {
      '2026-12-29': { reading: 5, skipping: 'lots', studying: 9999, assignments: -3, bogus: 1 },
      '2026-02-30': fullDay(),
      'bad': fullDay(),
      '2026-12-28': 'nope'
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
  assert.deepEqual(Object.keys(clean.log), ['2026-12-29']);
  assert.deepEqual(clean.log['2026-12-29'], { reading: 1, studying: 120 });
  assert.equal(clean.todos.length, 3);
  assert.deepEqual(clean.todos[0], { id: 'a', text: 'read chapter 3', done: true, createdAt: 42 });
  assert.notEqual(clean.todos[1].id, 'a');
  assert.equal(clean.todos[1].done, false);
  assert.equal(clean.todos[2].text.length, H.MAX_TODO_LEN);
  assert.deepEqual(H.sanitizeState(null), { log: {}, todos: [] });
  assert.deepEqual(H.sanitizeState('{oops'), { log: {}, todos: [] });
});
