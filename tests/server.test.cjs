const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const H = require('../habits.js');
const csv = require('../csv.js');
const { createServer } = require('../server.js');

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'reckoner-habits-test-'));
}

function start(dataDir) {
  return new Promise((resolve, reject) => {
    const server = createServer({ dataDir });
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve({ server, base: 'http://127.0.0.1:' + server.address().port }));
  });
}

function stop(server) {
  return new Promise((resolve) => {
    server.close(() => resolve());
    if (server.closeAllConnections) server.closeAllConnections();
  });
}

async function request(base, method, urlPath, body, rawBody) {
  const init = { method, headers: {} };
  if (body !== undefined) {
    init.headers['Content-Type'] = 'application/json';
    init.body = rawBody ? body : JSON.stringify(body);
  }
  const res = await fetch(base + urlPath, init);
  const text = await res.text();
  let data = null;
  try { data = JSON.parse(text); } catch (err) { /* not JSON */ }
  return { status: res.status, headers: res.headers, text, data };
}

function readCsv(dataDir, name) {
  return csv.parseObjects(fs.readFileSync(path.join(dataDir, name), 'utf8'));
}

function snapshotFiles(dataDir) {
  return Object.fromEntries(fs.readdirSync(dataDir).sort().map((name) => [name, fs.readFileSync(path.join(dataDir, name), 'utf8')]));
}

test('fresh data dir creates all CSV files, defaults, and stays stable across restart', async () => {
  const dataDir = tempDir();
  try {
    let { server, base } = await start(dataDir);
    try {
      const res = await request(base, 'GET', '/api/state');
      assert.equal(res.status, 200);
      assert.equal(res.data.fresh, true);
      assert.deepEqual(res.data.state.habits.map((h) => h.id), ['reading', 'journalling', 'skipping', 'assignments', 'studying']);
      assert.deepEqual(res.data.state.log, {});
      assert.deepEqual(res.data.state.todos, []);
      assert.deepEqual(res.data.settings, { theme: 'reckoner', mode: 'dark' });
      assert.match(res.data.revision, /^[0-9a-f]{24}$/);

      assert.deepEqual(fs.readdirSync(dataDir).sort(), ['habits.csv', 'log.csv', 'settings.csv', 'streaks.csv', 'todos.csv']);
      assert.equal(readCsv(dataDir, 'habits.csv').length, 5);
      assert.deepEqual(readCsv(dataDir, 'habits.csv')[0], {
        id: 'reading', name: 'Reading', note: 'daily check', target: '1', step: '1', unit: '', color: 'h1'
      });
      assert.deepEqual(readCsv(dataDir, 'log.csv'), []);
      assert.deepEqual(readCsv(dataDir, 'todos.csv'), []);
      assert.deepEqual(readCsv(dataDir, 'settings.csv'), [{ key: 'theme', value: 'reckoner' }, { key: 'mode', value: 'dark' }]);
      const streaks = readCsv(dataDir, 'streaks.csv');
      assert.equal(streaks.length, 6);
      assert.equal(streaks[0].scope, 'overall');
      assert.equal(streaks[0].current_streak, '0');
      assert.equal(streaks[0].best_streak, '0');
      assert.equal(streaks[1].scope, 'habit');
      assert.equal(streaks[1].habit_id, 'reading');

      const rev = res.data.revision;
      await stop(server);
      ({ server, base } = await start(dataDir));
      const again = await request(base, 'GET', '/api/state');
      assert.equal(again.data.fresh, false);
      assert.equal(again.data.revision, rev);
      assert.deepEqual(again.data.state, res.data.state);
      assert.deepEqual(again.data.settings, res.data.settings);
    } finally {
      await stop(server);
    }
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('PUT persists habits, log, todos, settings and streaks as CSV and reloads them after restart', async () => {
  const dataDir = tempDir();
  try {
    let { server, base } = await start(dataDir);
    try {
      const initial = (await request(base, 'GET', '/api/state')).data;

      let state = H.defaultHabits ? H.sanitizeState(null) : null;
      const added = H.addHabit(state, { id: 'water', name: 'Water, "sparkling"', target: 8, step: 2, unit: 'glasses', color: '#7AA2F7' });
      assert.equal(added.error, null);
      state = added.state;
      state.log = {
        '2026-12-28': { reading: 1, journalling: 1, skipping: 1000, assignments: 120, studying: 120, water: 8 },
        '2026-12-29': { reading: 1, water: 8 }
      };
      state.todos = [
        { id: 't1', text: 'Buy milk, "oat"', done: false, createdAt: 1767000000000 },
        { id: 't2', text: 'Line\nbreak', done: true, createdAt: 1767000000001 }
      ];
      const settings = { theme: 'everforest', mode: 'light' };
      const saved = await request(base, 'PUT', '/api/state', { state, settings, baseRevision: initial.revision, asOf: '2026-12-29' });
      assert.equal(saved.status, 200);
      assert.equal(saved.data.fresh, false);
      assert.notEqual(saved.data.revision, initial.revision);
      assert.deepEqual(saved.data.settings, settings);
      assert.deepEqual(saved.data.state.habits[5], {
        id: 'water', name: 'Water, "sparkling"', note: '8 glasses / day', target: 8, step: 2, unit: 'glasses', color: '#7aa2f7'
      });

      const habitRows = readCsv(dataDir, 'habits.csv');
      assert.equal(habitRows.length, 6);
      assert.equal(habitRows[5].name, 'Water, "sparkling"');
      assert.equal(habitRows[5].color, '#7aa2f7');
      assert.equal(habitRows[5].note, '8 glasses / day');

      const logRows = readCsv(dataDir, 'log.csv');
      assert.equal(logRows.length, 8);
      assert.deepEqual(logRows.find((r) => r.date === '2026-12-29' && r.habit_id === 'water'), { date: '2026-12-29', habit_id: 'water', value: '8' });

      const todoRows = readCsv(dataDir, 'todos.csv');
      assert.deepEqual(todoRows, [
        { id: 't1', text: 'Buy milk, "oat"', done: 'false', created_at: '1767000000000' },
        { id: 't2', text: 'Line\nbreak', done: 'true', created_at: '1767000000001' }
      ]);

      assert.deepEqual(readCsv(dataDir, 'settings.csv'), [{ key: 'theme', value: 'everforest' }, { key: 'mode', value: 'light' }]);

      const streakRows = readCsv(dataDir, 'streaks.csv');
      assert.equal(streakRows.length, 7);
      assert.deepEqual(streakRows[0], { as_of: '2026-12-29', scope: 'overall', habit_id: '', name: 'All habits', current_streak: '1', best_streak: '1', total_days_done: '1' });
      const water = streakRows.find((r) => r.habit_id === 'water');
      assert.equal(water.current_streak, '2');
      assert.equal(water.best_streak, '2');
      assert.equal(water.total_days_done, '2');
      const reading = streakRows.find((r) => r.habit_id === 'reading');
      assert.equal(reading.current_streak, '2');
      assert.equal(reading.total_days_done, '2');

      await stop(server);
      ({ server, base } = await start(dataDir));
      const reloaded = await request(base, 'GET', '/api/state');
      assert.equal(reloaded.status, 200);
      assert.equal(reloaded.data.fresh, false);
      assert.equal(reloaded.data.revision, saved.data.revision);
      assert.deepEqual(reloaded.data.state, saved.data.state);
      assert.deepEqual(reloaded.data.settings, settings);
    } finally {
      await stop(server);
    }
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('stale revisions get 409, invalid payloads are rejected or sanitised, and files stay valid', async () => {
  const dataDir = tempDir();
  try {
    const { server, base } = await start(dataDir);
    try {
      const initial = (await request(base, 'GET', '/api/state')).data;
      const before = snapshotFiles(dataDir);

      const stale = await request(base, 'PUT', '/api/state', { state: initial.state, settings: initial.settings, baseRevision: 'nope' });
      assert.equal(stale.status, 409);
      assert.equal(stale.data.revision, initial.revision);
      assert.deepEqual(snapshotFiles(dataDir), before); // nothing written on conflict

      assert.equal((await request(base, 'POST', '/api/state', {})).status, 405);
      assert.equal((await request(base, 'PUT', '/api/state', '{oops', true)).status, 400);
      assert.equal((await request(base, 'PUT', '/api/state', { baseRevision: initial.revision })).status, 400);
      const huge = await request(base, 'PUT', '/api/state', 'x'.repeat(1100000), true);
      assert.equal(huge.status, 413);
      assert.deepEqual(snapshotFiles(dataDir), before);

      const messy = {
        state: {
          habits: [
            { id: 'water', name: '  Water  ', target: '999999', step: '0', unit: 'glasses', color: '#AABBCC' },
            { id: 'water', name: 'Dup', target: 2, color: 'h2' },
            { name: '', target: 3 },
            null
          ],
          log: { '2026-12-29': { water: 999999, ghost: 5 }, 'bad': { water: 1 } },
          todos: [{ id: 't', text: '  hi, "there"  ', done: 'yes' }, null, { text: '' }]
        },
        settings: { theme: 'not-a-theme', mode: 'light' },
        baseRevision: initial.revision,
        asOf: '2026-12-29'
      };
      const saved = await request(base, 'PUT', '/api/state', messy);
      assert.equal(saved.status, 200);
      const expectedState = H.sanitizeState(messy.state);
      assert.deepEqual(saved.data.state, expectedState);
      assert.deepEqual(saved.data.settings, { theme: 'reckoner', mode: 'light' });
      assert.equal(saved.data.state.habits[0].target, 100000);
      assert.equal(saved.data.state.habits[0].step, 1);
      assert.equal(saved.data.state.habits[0].color, '#aabbcc');
      assert.equal(saved.data.state.habits[1].id, 'h2');
      assert.deepEqual(saved.data.state.log, { '2026-12-29': { water: 100000 } });
      assert.deepEqual(saved.data.state.todos, [{ id: 't', text: 'hi, "there"', done: false, createdAt: 0 }]);

      assert.equal(readCsv(dataDir, 'habits.csv').length, 2);
      assert.equal(readCsv(dataDir, 'log.csv').length, 1);
      assert.equal(readCsv(dataDir, 'log.csv')[0].value, '100000');
      assert.equal(readCsv(dataDir, 'settings.csv')[1].value, 'light');

      // The old revision stays stale after the save.
      const staleAgain = await request(base, 'PUT', '/api/state', { state: expectedState, settings: { theme: 'nord', mode: 'dark' }, baseRevision: initial.revision });
      assert.equal(staleAgain.status, 409);
      assert.equal(staleAgain.data.revision, saved.data.revision);
    } finally {
      await stop(server);
    }
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('static files, security headers, bootstrap theme script and health endpoint behave', async () => {
  const dataDir = tempDir();
  try {
    const { server, base } = await start(dataDir);
    try {
      const index = await request(base, 'GET', '/');
      assert.equal(index.status, 200);
      assert.match(index.headers.get('content-type'), /text\/html/);
      assert.match(index.headers.get('content-security-policy'), /default-src 'self'/);
      assert.equal(index.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(index.headers.get('cache-control'), 'no-cache');
      assert.match(index.text, /\/api\/bootstrap\.js/);
      assert.doesNotMatch(index.text, /theme-init\.js/);

      const css = await request(base, 'GET', '/styles.css');
      assert.equal(css.status, 200);
      assert.match(css.headers.get('content-type'), /text\/css/);
      const font = await request(base, 'GET', '/assets/fonts/JetBrainsMono-Regular.woff2');
      assert.equal(font.status, 200);
      assert.equal(font.headers.get('content-type'), 'font/woff2');
      assert.equal((await request(base, 'GET', '/assets/arch.svg')).status, 200);
      assert.equal((await request(base, 'HEAD', '/')).status, 200);

      assert.equal((await request(base, 'GET', '/server.js')).status, 404);
      assert.equal((await request(base, 'GET', '/package.json')).status, 404);
      assert.equal((await request(base, 'GET', '/..%2fserver.js')).status, 404);
      assert.equal((await request(base, 'GET', '/theme-init.js')).status, 404);
      assert.equal((await request(base, 'GET', '/assets/../server.js')).status, 404);

      assert.equal((await request(base, 'POST', '/api/state', {})).status, 405);
      assert.equal((await request(base, 'POST', '/healthz')).status, 405);
      const health = await request(base, 'GET', '/healthz');
      assert.equal(health.status, 200);
      assert.equal(health.text, 'ok\n');

      const bootDefault = await request(base, 'GET', '/api/bootstrap.js');
      assert.equal(bootDefault.status, 200);
      assert.match(bootDefault.headers.get('content-type'), /javascript/);
      assert.equal(bootDefault.headers.get('cache-control'), 'no-store');
      assert.match(bootDefault.text, /"reckoner"/);
      assert.match(bootDefault.text, /"dark"/);

      const initial = (await request(base, 'GET', '/api/state')).data;
      const saved = await request(base, 'PUT', '/api/state', {
        state: initial.state, settings: { theme: 'nord', mode: 'light' }, baseRevision: initial.revision, asOf: '2026-12-29'
      });
      assert.equal(saved.status, 200);
      const bootSaved = await request(base, 'GET', '/api/bootstrap.js');
      assert.match(bootSaved.text, /"nord"/);
      assert.match(bootSaved.text, /"light"/);
    } finally {
      await stop(server);
    }
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('existing CSVs are loaded, missing companion files are created, and custom habits survive startup', async () => {
  const dataDir = tempDir();
  try {
    fs.writeFileSync(path.join(dataDir, 'habits.csv'),
      '\uFEFFid,name,note,target,step,unit,color\r\nwater,Drink water,8 glasses / day,8,1,glasses,#7aa2f7\r\n', 'utf8');
    const { server, base } = await start(dataDir);
    try {
      const res = await request(base, 'GET', '/api/state');
      assert.equal(res.status, 200);
      assert.equal(res.data.fresh, false); // habits.csv existed, so this is not a first run
      assert.equal(res.data.state.habits.length, 1);
      assert.equal(res.data.state.habits[0].id, 'water');
      assert.equal(res.data.state.habits[0].color, '#7aa2f7');
      assert.deepEqual(fs.readdirSync(dataDir).sort(), ['habits.csv', 'log.csv', 'settings.csv', 'streaks.csv', 'todos.csv']);
      assert.deepEqual(readCsv(dataDir, 'settings.csv'), [{ key: 'theme', value: 'reckoner' }, { key: 'mode', value: 'dark' }]);
      const streaks = readCsv(dataDir, 'streaks.csv');
      assert.equal(streaks.length, 2);
      assert.equal(streaks[0].scope, 'overall');
      assert.equal(streaks[1].habit_id, 'water');
    } finally {
      await stop(server);
    }
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
