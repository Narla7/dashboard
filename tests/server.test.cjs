const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const H = require('../habits.js');
const csv = require('../csv.js');
const { createServer, openStore, hashPassword, verifyPassword } = require('../server.js');

const ADMIN = { username: 'narla', displayName: 'Narla', password: 'correct horse battery' };
const DEFAULT_SETTINGS = { theme: 'reckoner', mode: 'dark', timezone: 'UTC', reminderEnabled: false, reminderTime: '09:00', reminderUrl: '', reminderType: 'ntfy' };
function settingsWith(overrides) { return Object.assign({}, DEFAULT_SETTINGS, overrides || {}); }
function settingsRows(theme, mode, extra) {
  const s = settingsWith(Object.assign({ theme, mode }, extra || {}));
  return [
    { key: 'theme', value: s.theme }, { key: 'mode', value: s.mode }, { key: 'timezone', value: s.timezone },
    { key: 'reminder_enabled', value: String(s.reminderEnabled) }, { key: 'reminder_time', value: s.reminderTime },
    { key: 'reminder_url', value: s.reminderUrl }, { key: 'reminder_type', value: s.reminderType }
  ];
}

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'reckoner-habits-test-'));
}

function start(dataDir, options) {
  return new Promise((resolve, reject) => {
    const server = createServer(Object.assign({ dataDir }, options || {}));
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

class Client {
  constructor(base) {
    this.base = base;
    this.cookie = '';
  }
  async request(method, urlPath, body, extra) {
    const opts = extra || {};
    const headers = {};
    if (this.cookie) headers.Cookie = this.cookie;
    if (opts.origin) headers.Origin = opts.origin;
    const init = { method, headers };
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
      init.body = opts.raw ? body : JSON.stringify(body);
    }
    const res = await fetch(this.base + urlPath, init);
    const text = await res.text();
    let data = null;
    try { data = JSON.parse(text); } catch (err) { /* not JSON */ }
    const setCookies = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
    if (setCookies.length) {
      const first = setCookies[0].split(';')[0];
      this.cookie = first.endsWith('=') ? '' : first;
    }
    return { status: res.status, headers: res.headers, text, data, setCookies };
  }
  get(p) { return this.request('GET', p); }
  async getBuffer(p) {
    const headers = {};
    if (this.cookie) headers.Cookie = this.cookie;
    const res = await fetch(this.base + p, { headers });
    return { status: res.status, headers: res.headers, buffer: Buffer.from(await res.arrayBuffer()) };
  }
  post(p, body, extra) { return this.request('POST', p, body, extra); }
  put(p, body, extra) { return this.request('PUT', p, body, extra); }
  del(p, extra) { return this.request('DELETE', p, undefined, extra); }
}

async function setupAdmin(client, overrides) {
  const res = await client.post('/api/auth/setup', Object.assign({}, ADMIN, overrides || {}));
  assert.equal(res.status, 201, JSON.stringify(res.data));
  return res.data.user;
}

function userDir(dataDir, id) { return path.join(dataDir, 'users', id); }
function readCsv(dir, name) { return csv.parseObjects(fs.readFileSync(path.join(dir, name), 'utf8')); }
function snapshotDir(dir) {
  const files = {};
  fs.readdirSync(dir).sort().forEach((name) => {
    const full = path.join(dir, name);
    if (fs.statSync(full).isFile()) files[name] = fs.readFileSync(full, 'utf8');
  });
  return files;
}

function parseStoredZip(buf) {
  const files = {};
  let off = 0;
  while (off + 30 <= buf.length && buf.readUInt32LE(off) === 0x04034b50) {
    assert.equal(buf.readUInt16LE(off + 6) & 8, 0);
    assert.equal(buf.readUInt16LE(off + 8), 0);
    const crc = buf.readUInt32LE(off + 14);
    const size = buf.readUInt32LE(off + 18);
    const nameLen = buf.readUInt16LE(off + 26);
    const extraLen = buf.readUInt16LE(off + 28);
    const name = buf.slice(off + 30, off + 30 + nameLen).toString('utf8');
    const start = off + 30 + nameLen + extraLen;
    const data = buf.slice(start, start + size);
    assert.equal(data.length, size);
    files[name] = { data, crc };
    off = start + size;
  }
  assert.equal(buf.readUInt32LE(buf.length - 22), 0x06054b50);
  return files;
}

test('fresh server needs setup; setup creates admin + per-user CSV folder; session survives restart', async () => {
  const dataDir = tempDir();
  try {
    let { server, base } = await start(dataDir);
    try {
      const anon = new Client(base);
      const health = await anon.get('/healthz');
      assert.equal(health.status, 200);
      assert.equal(health.text, 'ok\n');
      assert.deepEqual(await anon.get('/api/auth').then((r) => r.data), { user: null, needsSetup: true });
      assert.equal((await anon.get('/api/state')).status, 401);
      assert.equal((await anon.get('/api/users')).status, 401);
      assert.deepEqual(fs.readdirSync(dataDir).sort(), ['.session_secret', 'users.csv']);
      assert.deepEqual(readCsv(dataDir, 'users.csv'), []);

    } finally { await stop(server); }
  } finally { fs.rmSync(dataDir, { recursive: true, force: true }); }

  const dir2 = tempDir();
  try {
    let { server, base } = await start(dir2);
    try {
      const admin = new Client(base);
      const before = await admin.post('/api/auth/setup', { username: 'Narla', password: '' });
      assert.equal(before.status, 400);
      assert.equal(before.setCookies.length, 0);
      const res = await admin.post('/api/auth/setup', ADMIN);
      assert.equal(res.status, 201);
      assert.equal(res.data.user.username, 'narla');
      assert.equal(res.data.user.displayName, 'Narla');
      assert.equal(res.data.user.role, 'admin');
      assert.equal(res.data.user.passwordHash, undefined);
      assert.equal(res.setCookies.length, 1);
      assert.match(res.setCookies[0], /HttpOnly/);
      assert.match(res.setCookies[0], /SameSite=Strict/);
      assert.match(res.setCookies[0], /Path=\//);
      assert.equal(admin.cookie.startsWith('rh_session='), true);
      const id = res.data.user.id;

      assert.equal((await new Client(base).post('/api/auth/setup', { username: 'second', password: 'longenough' })).status, 403);
      assert.deepEqual((await admin.get('/api/auth')).data, { user: res.data.user, needsSetup: false });

      const usersText = fs.readFileSync(path.join(dir2, 'users.csv'), 'utf8');
      assert.doesNotMatch(usersText, /short|correct horse battery/);
      const usersRows = csv.parseObjects(usersText);
      assert.equal(usersRows.length, 1);
      assert.equal(usersRows[0].username, 'narla');
      assert.equal(usersRows[0].role, 'admin');
      assert.match(usersRows[0].password_hash, /^scrypt\$[0-9a-f]+\$[0-9a-f]+$/);
      assert.equal(fs.statSync(path.join(dir2, 'users.csv')).mode & 0o777, 0o600);
      assert.equal(fs.statSync(path.join(dir2, '.session_secret')).mode & 0o777, 0o600);

      const dir = userDir(dir2, id);
      assert.deepEqual(fs.readdirSync(dir).sort(), ['habits.csv', 'log.csv', 'notes.csv', 'pauses.csv', 'settings.csv', 'streaks.csv', 'todos.csv', '.import_pending'].sort());
      assert.equal(readCsv(dir, 'habits.csv').length, 5);
      assert.equal(readCsv(dir, 'habits.csv')[0].start_date, H.dateKey(H.today(new Date(res.data.user.createdAt))));
      assert.deepEqual(readCsv(dir, 'settings.csv'), settingsRows('reckoner', 'dark'));
      assert.equal(readCsv(dir, 'streaks.csv').length, 6);

      const state = await admin.get('/api/state');
      assert.equal(state.status, 200);
      assert.equal(state.data.legacyImport, true); // brand-new store: allow one-time localStorage import
      assert.equal(state.data.state.habits.length, 5);
      assert.equal(fs.existsSync(path.join(dir, '.import_pending')), true);

      // first save clears the import marker
      const saved = await admin.put('/api/state', { state: state.data.state, settings: { theme: 'nord', mode: 'light' }, baseRevision: state.data.revision, asOf: '2026-12-29' });
      assert.equal(saved.status, 200);
      assert.equal(saved.data.legacyImport, false);
      assert.equal(fs.existsSync(path.join(dir, '.import_pending')), false);

      const rev = saved.data.revision;
      await stop(server);
      ({ server, base } = await start(dir2));
      admin.base = base;
      const again = await admin.get('/api/state'); // same cookie, same persisted secret
      assert.equal(again.status, 200);
      assert.equal(again.data.revision, rev);
      assert.deepEqual(again.data.settings, settingsWith({ theme: 'nord', mode: 'light' }));
      assert.equal(again.data.fresh, false);
      assert.equal(again.data.legacyImport, false);
      const boot = await admin.get('/api/bootstrap.js');
      assert.match(boot.text, /"nord"/);
      assert.match(boot.text, /"light"/);
    } finally { await stop(server); }
  } finally { fs.rmSync(dir2, { recursive: true, force: true }); }
});

test('login, logout, tampered cookies, cross-origin checks, rate limiting and password hashing', async () => {
  const dataDir = tempDir();
  try {
    const { server, base } = await start(dataDir);
    try {
      const admin = new Client(base);
      await setupAdmin(admin);
      assert.equal(verifyPassword(ADMIN.password, hashPassword(ADMIN.password)), true);
      assert.equal(verifyPassword('wrong', hashPassword(ADMIN.password)), false);

      const logout = await admin.post('/api/auth/logout');
      assert.equal(logout.status, 200);
      assert.match(logout.setCookies[0], /Max-Age=0/);
      assert.equal((await admin.get('/api/state')).status, 401);

      const client = new Client(base);
      assert.equal((await client.post('/api/auth/login', { username: 'narla', password: 'wrong password' })).status, 401);
      const wrongUser = await client.post('/api/auth/login', { username: 'nobody', password: 'whatever123' });
      assert.equal(wrongUser.status, 401);
      assert.equal(wrongUser.data.error, 'Incorrect username or password.');
      const ok = await client.post('/api/auth/login', { username: 'NARLA', password: ADMIN.password });
      assert.equal(ok.status, 200);
      assert.equal(ok.data.user.username, 'narla');
      assert.equal((await client.get('/api/state')).status, 200);

      // tampered cookie rejected
      const forged = new Client(base);
      forged.cookie = client.cookie.replace(/.$/, (c) => (c === 'a' ? 'b' : 'a'));
      assert.equal((await forged.get('/api/state')).status, 401);

      // cross-origin mutating requests are blocked; same-origin works
      const origin = new URL(base).origin;
      assert.equal((await client.post('/api/auth/logout', undefined, { origin: 'http://evil.example' })).status, 403);
      assert.equal((await client.post('/api/users', { username: 'bob', password: 'password123' }, { origin: 'http://evil.example' })).status, 403);
      assert.equal((await client.post('/api/users', { username: 'bob', password: 'password123' }, { origin })).status, 201);

      // rate limit after repeated failures
      const rl = new Client(base);
      for (let i = 0; i < 8; i++) assert.equal((await rl.post('/api/auth/login', { username: 'narla', password: 'bad' })).status, 401);
      const blocked = await rl.post('/api/auth/login', { username: 'narla', password: 'bad' });
      assert.equal(blocked.status, 429);
      assert.ok(Number(blocked.headers.get('retry-after')) > 0);
      const stillBlocked = await rl.post('/api/auth/login', { username: 'narla', password: ADMIN.password });
      assert.equal(stillBlocked.status, 429);
    } finally { await stop(server); }
  } finally { fs.rmSync(dataDir, { recursive: true, force: true }); }
});

test('admin can list, create and remove users; each user has isolated CSV data; non-admins are blocked', async () => {
  const dataDir = tempDir();
  try {
    const { server, base } = await start(dataDir);
    try {
      const admin = new Client(base);
      const adminUser = await setupAdmin(admin);
      const adminDir = userDir(dataDir, adminUser.id);
      const stateA = (await admin.get('/api/state')).data;
      const customA = structuredClone(stateA.state);
      customA.habits.push({ id: 'adminonly', name: 'Admin only', note: 'daily check', target: 1, step: 1, unit: '', color: '#b48ead' });
      customA.todos = [{ id: 'ta', text: 'admin todo', done: false, createdAt: 1 }];
      const savedA = await admin.put('/api/state', { state: customA, settings: { theme: 'gruvbox', mode: 'dark' }, baseRevision: stateA.revision, asOf: '2026-12-29' });
      assert.equal(savedA.status, 200);
      const adminSnapshot = snapshotDir(adminDir);

      // validation
      assert.equal((await admin.post('/api/users', { username: 'bob', password: '' })).status, 400);
      assert.equal((await admin.post('/api/users', { username: 'narla', password: 'longenough' })).status, 400);
      assert.equal((await admin.post('/api/users', { username: 'bob', password: 'longenough', role: 'owner' })).status, 400);

      const created = await admin.post('/api/users', { username: 'bob', displayName: 'Bob B', password: 'bobpassword1', role: 'user' });
      assert.equal(created.status, 201);
      const bob = created.data.user;
      assert.equal(bob.username, 'bob');
      assert.equal(bob.role, 'user');
      assert.equal(bob.displayName, 'Bob B');
      assert.equal(bob.habitCount, 5);
      const bobDir = userDir(dataDir, bob.id);
      assert.equal(readCsv(bobDir, 'habits.csv').length, 5);
      assert.equal(fs.existsSync(path.join(bobDir, '.import_pending')), false); // only first setup gets browser import

      const createdAdmin = await admin.post('/api/users', { username: 'alex', displayName: '', password: 'alexpassword1', role: 'admin' });
      assert.equal(createdAdmin.status, 201);
      assert.equal(createdAdmin.data.user.role, 'admin');
      assert.equal(createdAdmin.data.user.displayName, 'alex');

      const list = await admin.get('/api/users');
      assert.equal(list.status, 200);
      assert.equal(list.data.users.length, 3);
      assert.equal(list.data.users.some((u) => u.username === 'bob' && u.habitCount === 5), true);
      assert.doesNotMatch(JSON.stringify(list.data), /password|scrypt\$/i);

      // Bob logs in and sees only his own defaults
      const bobClient = new Client(base);
      assert.equal((await bobClient.post('/api/auth/login', { username: 'bob', password: 'bobpassword1' })).status, 200);
      const stateB = (await bobClient.get('/api/state')).data;
      assert.deepEqual(stateB.state.habits.map((h) => h.id), ['reading', 'journalling', 'skipping', 'assignments', 'studying']);
      assert.deepEqual(stateB.settings, DEFAULT_SETTINGS);
      assert.equal(stateB.legacyImport, false);
      const customB = structuredClone(stateB.state);
      customB.habits.push({ id: 'bobhabit', name: 'Bob habit', note: '2 / day', target: 2, step: 1, unit: '', color: '#7aa2f7' });
      customB.log = { '2026-12-29': { reading: 1, bobhabit: 2 } };
      customB.todos = [{ id: 'tb', text: 'bob todo', done: false, createdAt: 2 }];
      const savedB = await bobClient.put('/api/state', { state: customB, settings: { theme: 'mono', mode: 'light' }, baseRevision: stateB.revision, asOf: '2026-12-29' });
      assert.equal(savedB.status, 200);
      assert.equal(readCsv(bobDir, 'habits.csv').some((r) => r.id === 'bobhabit'), true);
      assert.equal(readCsv(bobDir, 'log.csv').length, 2);
      assert.deepEqual(snapshotDir(adminDir), adminSnapshot); // admin data untouched
      const adminAgain = (await admin.get('/api/state')).data;
      assert.equal(adminAgain.state.habits.some((h) => h.id === 'bobhabit'), false);
      assert.equal(adminAgain.state.habits.some((h) => h.id === 'adminonly'), true);
      assert.deepEqual(adminAgain.settings, settingsWith({ theme: 'gruvbox', mode: 'dark' }));

      // non-admin permissions
      assert.equal((await bobClient.get('/api/users')).status, 403);
      assert.equal((await bobClient.post('/api/users', { username: 'eve', password: 'longenough' })).status, 403);
      assert.equal((await bobClient.del('/api/users/' + adminUser.id)).status, 403);
      assert.equal((await bobClient.del('/api/users/' + bob.id)).status, 403);

      // admin can't delete self
      assert.equal((await admin.del('/api/users/' + adminUser.id)).status, 400);
      assert.equal((await admin.del('/api/users/missing')).status, 404);
      const removed = await admin.del('/api/users/' + bob.id);
      assert.equal(removed.status, 200);
      assert.equal(fs.existsSync(bobDir), false);
      assert.equal((await bobClient.get('/api/state')).status, 401); // deleted user's session is dead
      assert.equal((await admin.get('/api/users')).data.users.some((u) => u.id === bob.id), false);
      assert.equal(readCsv(adminDir, 'habits.csv').some((r) => r.id === 'adminonly'), true);
    } finally { await stop(server); }
  } finally { fs.rmSync(dataDir, { recursive: true, force: true }); }
});

test('state saves: stale revision gets 409, bad payloads rejected or sanitised, CSV files stay valid', async () => {
  const dataDir = tempDir();
  try {
    const { server, base } = await start(dataDir);
    try {
      const admin = new Client(base);
      const user = await setupAdmin(admin);
      const dir = userDir(dataDir, user.id);
      const initial = (await admin.get('/api/state')).data;
      // consume the import marker so snapshots are stable
      const first = await admin.put('/api/state', { state: initial.state, settings: initial.settings, baseRevision: initial.revision, asOf: '2026-12-29' });
      assert.equal(first.status, 200);
      const revision = first.data.revision;
      const before = snapshotDir(dir);

      const stale = await admin.put('/api/state', { state: initial.state, settings: initial.settings, baseRevision: 'nope' });
      assert.equal(stale.status, 409);
      assert.equal(stale.data.revision, revision);
      assert.deepEqual(snapshotDir(dir), before);

      assert.equal((await admin.request('POST', '/api/state', {})).status, 405);
      assert.equal((await admin.put('/api/state', '{oops', { raw: true })).status, 400);
      assert.equal((await admin.put('/api/state', { baseRevision: revision })).status, 400);
      assert.equal((await admin.put('/api/state', 'x'.repeat(8100000), { raw: true })).status, 413);

      let state = H.sanitizeState(null, { defaultStartDate: '2026-12-01' });
      const added = H.addHabit(state, { id: 'water', name: 'Water, "sparkling"', target: 8, step: 2, unit: 'glasses', color: '#7AA2F7', startDate: '2026-12-01' });
      state = added.state;
      state.log = {
        '2026-12-28': { reading: 1, journalling: 1, skipping: 1000, assignments: 120, studying: 120, water: 8 },
        '2026-12-29': { reading: 1, water: 8 }
      };
      state.todos = [{ id: 't1', text: 'Buy milk, "oat"', done: false, createdAt: 1767000000000 }, { id: 't2', text: 'Line\nbreak', done: true, createdAt: 1767000000001 }];
      const saved = await admin.put('/api/state', { state, settings: { theme: 'everforest', mode: 'light' }, baseRevision: revision, asOf: '2026-12-29' });
      assert.equal(saved.status, 200);
      assert.deepEqual(saved.data.settings, settingsWith({ theme: 'everforest', mode: 'light' }));
      assert.equal(readCsv(dir, 'habits.csv').length, 6);
      assert.equal(readCsv(dir, 'habits.csv')[5].name, 'Water, "sparkling"');
      assert.equal(readCsv(dir, 'habits.csv')[5].days, '1111111');
      assert.equal(readCsv(dir, 'habits.csv')[5].archived_on, '');
      assert.deepEqual(readCsv(dir, 'todos.csv'), [
        { id: 't1', text: 'Buy milk, "oat"', done: 'false', created_at: '1767000000000' },
        { id: 't2', text: 'Line\nbreak', done: 'true', created_at: '1767000000001' }
      ]);
      assert.equal(readCsv(dir, 'log.csv').length, 8);
      assert.deepEqual(readCsv(dir, 'settings.csv'), settingsRows('everforest', 'light'));
      const streaks = readCsv(dir, 'streaks.csv');
      assert.equal(streaks.length, 7);
      assert.equal(streaks[0].current_streak, '1');
      assert.equal(streaks.find((r) => r.habit_id === 'water').current_streak, '2');

      const messy = {
        state: {
          habits: [{ id: 'x', name: '  X  ', target: '999999', step: '0', unit: '', color: '#AABBCC' }, { id: 'x', name: 'Dup', target: 2, color: 'h2' }, { name: '' }],
          log: { '2026-12-29': { x: 999999, ghost: 5 }, 'bad': { x: 1 } },
          todos: [{ id: 't', text: '  hi, "there"  ', done: 'yes' }]
        },
        settings: { theme: 'not-a-theme', mode: 'dark' },
        baseRevision: saved.data.revision,
        asOf: '2026-12-29'
      };
      const cleaned = await admin.put('/api/state', messy);
      assert.equal(cleaned.status, 200);
      const expected = H.sanitizeState(messy.state, { defaultStartDate: H.dateKey(H.today(new Date(user.createdAt))) });
      assert.deepEqual(cleaned.data.state, expected);
      assert.equal(cleaned.data.state.habits[0].target, 100000);
      assert.equal(cleaned.data.settings.theme, 'everforest'); // invalid theme falls back to current
      assert.equal((await admin.put('/api/state', { state: expected, settings: { theme: 'mono', mode: 'dark' }, baseRevision: saved.data.revision })).status, 409);
    } finally { await stop(server); }
  } finally { fs.rmSync(dataDir, { recursive: true, force: true }); }
});

test('a user can remove every habit; the empty list and to-dos persist across restart', async () => {
  const dataDir = tempDir();
  try {
    let { server, base } = await start(dataDir);
    try {
      const admin = new Client(base);
      const user = await setupAdmin(admin);
      const dir = userDir(dataDir, user.id);
      const initial = (await admin.get('/api/state')).data;
      const emptied = {
        habits: [],
        log: { '2026-12-29': { studying: 120 } },
        todos: [{ id: 't1', text: 'keep this todo', done: false, createdAt: 1 }]
      };
      const saved = await admin.put('/api/state', { state: emptied, settings: { theme: 'mono', mode: 'light' }, baseRevision: initial.revision, asOf: '2026-12-29' });
      assert.equal(saved.status, 200);
      assert.deepEqual(saved.data.state.habits, []);
      assert.deepEqual(saved.data.state.log, {}); // orphaned log rows are dropped
      assert.equal(saved.data.state.todos.length, 1);
      assert.deepEqual(readCsv(dir, 'habits.csv'), []);
      assert.deepEqual(readCsv(dir, 'log.csv'), []);
      const streaks = readCsv(dir, 'streaks.csv');
      assert.equal(streaks.length, 1); // overall row only
      assert.equal(streaks[0].scope, 'overall');
      assert.equal(streaks[0].total_days_done, '0');

      await stop(server);
      ({ server, base } = await start(dataDir));
      admin.base = base;
      const again = await admin.get('/api/state');
      assert.equal(again.status, 200);
      assert.deepEqual(again.data.state.habits, []);
      assert.deepEqual(again.data.state.log, {});
      assert.equal(again.data.state.todos[0].text, 'keep this todo');
      assert.deepEqual(again.data.settings, settingsWith({ theme: 'mono', mode: 'light' }));

      // adding a habit from the empty state starts a clean list
      const addedState = Object.assign({}, again.data.state, {
        habits: [{ id: 'fresh', name: 'Fresh start', note: 'daily check', target: 1, step: 1, unit: '', color: '#7aa2f7' }]
      });
      const added = await admin.put('/api/state', { state: addedState, settings: again.data.settings, baseRevision: again.data.revision, asOf: '2026-12-29' });
      assert.equal(added.status, 200);
      assert.deepEqual(added.data.state.habits.map((h) => h.id), ['fresh']);
      assert.equal(readCsv(dir, 'habits.csv').length, 1);
    } finally { await stop(server); }
  } finally { fs.rmSync(dataDir, { recursive: true, force: true }); }
});

test('static files, CSP headers, bootstrap script, 404s and health endpoint', async () => {
  const dataDir = tempDir();
  try {
    const { server, base } = await start(dataDir);
    try {
      const anon = new Client(base);
      const index = await anon.get('/');
      assert.equal(index.status, 200);
      assert.match(index.headers.get('content-type'), /text\/html/);
      assert.match(index.headers.get('content-security-policy'), /default-src 'self'/);
      assert.equal(index.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(index.headers.get('cache-control'), 'no-cache');
      assert.match(index.text, /\/api\/bootstrap\.js/);
      assert.match(index.text, /id="modal-root"/);
      assert.match(index.text, /id="auth-screen"/);
      assert.doesNotMatch(index.text, /<dialog/i);
      assert.doesNotMatch(index.text, /window\.confirm|window\.alert|window\.prompt/);

      const css = await anon.get('/styles.css');
      assert.equal(css.status, 200);
      assert.match(css.headers.get('content-type'), /text\/css/);
      const font = await anon.get('/assets/fonts/JetBrainsMono-Regular.woff2');
      assert.equal(font.status, 200);
      assert.equal(font.headers.get('content-type'), 'font/woff2');
      assert.equal((await anon.get('/assets/arch.svg')).status, 200);
      assert.equal((await anon.request('HEAD', '/')).status, 200);

      assert.equal((await anon.get('/server.js')).status, 404);
      assert.equal((await anon.get('/..%2fserver.js')).status, 404);
      assert.equal((await anon.get('/assets/../server.js')).status, 404);
      assert.equal((await anon.get('/theme-init.js')).status, 404);
      assert.equal((await anon.get('/api/nope')).status, 404);
      assert.equal((await anon.request('POST', '/api/state', {})).status, 405);
      assert.equal((await anon.request('POST', '/healthz')).status, 405);

      const bootDefault = await anon.get('/api/bootstrap.js');
      assert.equal(bootDefault.status, 200);
      assert.match(bootDefault.headers.get('content-type'), /javascript/);
      assert.equal(bootDefault.headers.get('cache-control'), 'no-store');
      assert.match(bootDefault.text, /"reckoner"/);
      assert.match(bootDefault.text, /"dark"/);

      const admin = new Client(base);
      await setupAdmin(admin);
      const state = (await admin.get('/api/state')).data;
      await admin.put('/api/state', { state: state.state, settings: { theme: 'nord', mode: 'light' }, baseRevision: state.revision, asOf: '2026-12-29' });
      const bootUser = await admin.get('/api/bootstrap.js');
      assert.match(bootUser.text, /"nord"/);
      assert.match(bootUser.text, /"light"/);
      const bootAnon = await new Client(base).get('/api/bootstrap.js');
      assert.match(bootAnon.text, /"reckoner"/); // no session -> default theme
    } finally { await stop(server); }
  } finally { fs.rmSync(dataDir, { recursive: true, force: true }); }
});

test('first setup adopts real legacy root CSV data, and pristine default root files still allow browser import', async () => {
  // Real legacy data at the data dir root
  const legacyDir = tempDir();
  try {
    fs.writeFileSync(path.join(legacyDir, 'habits.csv'), 'id,name,note,target,step,unit,color\nwater,Drink water,8 glasses / day,8,1,glasses,#7aa2f7\n', 'utf8');
    fs.writeFileSync(path.join(legacyDir, 'log.csv'), 'date,habit_id,value\n2026-12-29,water,8\n', 'utf8');
    fs.writeFileSync(path.join(legacyDir, 'settings.csv'), 'key,value\ntheme,nord\nmode,light\n', 'utf8');
    const { server, base } = await start(legacyDir);
    try {
      const admin = new Client(base);
      const user = await setupAdmin(admin);
      const state = (await admin.get('/api/state')).data;
      assert.equal(state.state.habits.length, 1);
      assert.equal(state.state.habits[0].name, 'Drink water');
      assert.equal(state.state.log['2026-12-29'].water, 8);
      assert.deepEqual(state.settings, settingsWith({ theme: 'nord', mode: 'light' }));
      assert.equal(state.legacyImport, false); // real data existed, so don't import browser leftovers
      assert.equal(state.state.habits[0].startDate, H.dateKey(H.today(new Date(user.createdAt))));
      assert.equal(fs.existsSync(path.join(legacyDir, 'habits.csv')), false); // moved out of the root
      assert.equal(readCsv(userDir(legacyDir, user.id), 'habits.csv').length, 1);
    } finally { await stop(server); }
  } finally { fs.rmSync(legacyDir, { recursive: true, force: true }); }

  // Untouched default root CSVs (from the single-user version): adopt them but still allow browser import
  const pristineDir = tempDir();
  try {
    openStore(pristineDir);
    const { server, base } = await start(pristineDir);
    try {
      const admin = new Client(base);
      const user = await setupAdmin(admin);
      const state = (await admin.get('/api/state')).data;
      assert.equal(state.state.habits.length, 5);
      assert.equal(state.legacyImport, true);
      assert.equal(fs.existsSync(path.join(userDir(pristineDir, user.id), '.import_pending')), true);
      assert.equal(fs.existsSync(path.join(pristineDir, 'habits.csv')), false);
    } finally { await stop(server); }
  } finally { fs.rmSync(pristineDir, { recursive: true, force: true }); }
});

test('lifecycle fields, pauses, notes and reminder settings persist in CSV files across restart', async () => {
  const dataDir = tempDir();
  try {
    let { server, base } = await start(dataDir, { reminderIntervalMs: 0 });
    try {
      const admin = new Client(base);
      const user = await setupAdmin(admin);
      const dir = userDir(dataDir, user.id);
      const initial = (await admin.get('/api/state')).data;
      let state = initial.state;
      state.habits.forEach((h) => { h.startDate = '2026-12-01'; });
      const added = H.addHabit(state, { id: 'gym', name: 'Gym', target: 1, unit: '', color: 'h2', startDate: '2026-12-01', days: '1010100' });
      assert.equal(added.error, null);
      state = added.state;
      state = H.archiveHabit(state, 'reading', '2026-12-20');
      state = H.setPauses(state, '2026-12-25', '2026-12-26', '*', true);
      state = H.withNote(state, '2026-12-25', 'Christmas rest day, felt good.');
      const settings = settingsWith({
        theme: 'gruvbox', mode: 'dark', timezone: 'Europe/London', reminderEnabled: true,
        reminderTime: '07:30', reminderUrl: 'https://ntfy.sh/my-topic', reminderType: 'ntfy'
      });
      const saved = await admin.put('/api/state', { state, settings, baseRevision: initial.revision, asOf: '2026-12-29' });
      assert.equal(saved.status, 200);

      const habitRows = readCsv(dir, 'habits.csv');
      assert.deepEqual(Object.keys(habitRows[0]), ['id', 'name', 'note', 'target', 'step', 'unit', 'color', 'start_date', 'archived_on', 'days']);
      assert.equal(habitRows.find((h) => h.id === 'gym').days, '1010100');
      assert.equal(habitRows.find((h) => h.id === 'gym').start_date, '2026-12-01');
      assert.equal(habitRows.find((h) => h.id === 'reading').archived_on, '2026-12-20');
      assert.deepEqual(readCsv(dir, 'pauses.csv'), [
        { date: '2026-12-25', habit_id: '*' }, { date: '2026-12-26', habit_id: '*' }
      ]);
      assert.deepEqual(readCsv(dir, 'notes.csv'), [{ date: '2026-12-25', note: 'Christmas rest day, felt good.' }]);
      assert.deepEqual(readCsv(dir, 'settings.csv'), settingsRows('gruvbox', 'dark', settings));
      // invalid settings fall back to what is already stored instead of corrupting settings.csv
      const invalid = await admin.put('/api/state', {
        state: saved.data.state,
        settings: { theme: 'nord', timezone: 'Not/AZone', reminderTime: '99:99', reminderUrl: 'ftp://nope', reminderType: 'sms' },
        baseRevision: saved.data.revision, asOf: '2026-12-29'
      });
      assert.equal(invalid.status, 200);
      assert.equal(invalid.data.settings.theme, 'nord');
      assert.equal(invalid.data.settings.timezone, 'Europe/London');
      assert.equal(invalid.data.settings.reminderTime, '07:30');
      assert.equal(invalid.data.settings.reminderUrl, 'https://ntfy.sh/my-topic');
      assert.equal(invalid.data.settings.reminderType, 'ntfy');
      // blank reminder URL is allowed to turn reminders off
      const clearedUrl = await admin.put('/api/state', {
        state: invalid.data.state,
        settings: Object.assign({}, invalid.data.settings, { reminderUrl: '' }),
        baseRevision: invalid.data.revision, asOf: '2026-12-29'
      });
      assert.equal(clearedUrl.status, 200);
      assert.equal(clearedUrl.data.settings.reminderUrl, '');

      await stop(server);
      ({ server, base } = await start(dataDir, { reminderIntervalMs: 0 }));
      admin.base = base;
      const again = (await admin.get('/api/state')).data;
      assert.equal(again.state.habits.find((h) => h.id === 'gym').days, '1010100');
      assert.equal(again.state.habits.find((h) => h.id === 'reading').archivedOn, '2026-12-20');
      assert.deepEqual(again.state.pauses, [{ date: '2026-12-25', habitId: '*' }, { date: '2026-12-26', habitId: '*' }]);
      assert.deepEqual(again.state.notes, { '2026-12-25': 'Christmas rest day, felt good.' });
      assert.equal(again.settings.theme, 'nord');
      assert.equal(again.settings.timezone, 'Europe/London');
      assert.equal(again.settings.reminderEnabled, true);
      assert.equal(again.settings.reminderUrl, '');
    } finally { await stop(server); }
  } finally { fs.rmSync(dataDir, { recursive: true, force: true }); }
});

test('password change, logout-all and admin reset invalidate old sessions', async () => {
  const dataDir = tempDir();
  try {
    const { server, base } = await start(dataDir, { reminderIntervalMs: 0 });
    try {
      const admin = new Client(base);
      const adminUser = await setupAdmin(admin);
      const otherDevice = new Client(base);
      assert.equal((await otherDevice.post('/api/auth/login', { username: 'narla', password: ADMIN.password })).status, 200);

      assert.equal((await new Client(base).post('/api/auth/password', { currentPassword: 'x', newPassword: 'abcdefgh' })).status, 401);
      assert.equal((await admin.post('/api/auth/password', { currentPassword: 'wrong', newPassword: 'newpassword1' })).status, 401);
      assert.equal((await admin.post('/api/auth/password', { currentPassword: ADMIN.password, newPassword: '' })).status, 400);
      const changed = await admin.post('/api/auth/password', { currentPassword: ADMIN.password, newPassword: 'newpassword1' });
      assert.equal(changed.status, 200);
      assert.equal(changed.setCookies.length, 1);
      assert.equal((await admin.get('/api/state')).status, 200); // this device got a fresh cookie
      assert.equal((await otherDevice.get('/api/state')).status, 401);
      assert.equal((await new Client(base).post('/api/auth/login', { username: 'narla', password: ADMIN.password })).status, 401);
      assert.equal((await new Client(base).post('/api/auth/login', { username: 'narla', password: 'newpassword1' })).status, 200);
      assert.doesNotMatch(fs.readFileSync(path.join(dataDir, 'users.csv'), 'utf8'), /newpassword1/);

      const device2 = new Client(base);
      assert.equal((await device2.post('/api/auth/login', { username: 'narla', password: 'newpassword1' })).status, 200);
      const loggedOutAll = await admin.post('/api/auth/logout-all');
      assert.equal(loggedOutAll.status, 200);
      assert.equal(loggedOutAll.setCookies.length, 1);
      assert.equal((await admin.get('/api/state')).status, 200);
      assert.equal((await device2.get('/api/state')).status, 401);

      const created = await admin.post('/api/users', { username: 'bob', password: 'bobpassword1', role: 'user' });
      assert.equal(created.status, 201);
      const bobUser = created.data.user;
      const bob = new Client(base);
      assert.equal((await bob.post('/api/auth/login', { username: 'bob', password: 'bobpassword1' })).status, 200);
      assert.equal((await bob.post('/api/users/' + adminUser.id + '/password', { newPassword: 'whatever123' })).status, 403);
      assert.equal((await admin.post('/api/users/' + bobUser.id + '/password', { newPassword: '' })).status, 400);
      assert.equal((await admin.post('/api/users/' + adminUser.id + '/password', { newPassword: 'whatever123' })).status, 400);
      assert.equal((await admin.post('/api/users/missing/password', { newPassword: 'whatever123' })).status, 404);
      const reset = await admin.post('/api/users/' + bobUser.id + '/password', { newPassword: 'newbobpass1' });
      assert.equal(reset.status, 200);
      assert.equal((await bob.get('/api/state')).status, 401);
      assert.equal((await new Client(base).post('/api/auth/login', { username: 'bob', password: 'bobpassword1' })).status, 401);
      assert.equal((await new Client(base).post('/api/auth/login', { username: 'bob', password: 'newbobpass1' })).status, 200);
    } finally { await stop(server); }
  } finally { fs.rmSync(dataDir, { recursive: true, force: true }); }
});

test('passwords have no length restrictions', async () => {
  const dataDir = tempDir();
  try {
    const { server, base } = await start(dataDir, { reminderIntervalMs: 0 });
    try {
      const admin = new Client(base);
      await setupAdmin(admin);
      const short = await admin.post('/api/users', { username: 'shortpw', password: 'x', role: 'user' });
      assert.equal(short.status, 201);
      assert.equal((await new Client(base).post('/api/auth/login', { username: 'shortpw', password: 'x' })).status, 200);

      const longPassword = 'p'.repeat(2000);
      const long = await admin.post('/api/users', { username: 'longpw', password: longPassword, role: 'user' });
      assert.equal(long.status, 201);
      assert.equal((await new Client(base).post('/api/auth/login', { username: 'longpw', password: longPassword })).status, 200);

      const longClient = new Client(base);
      assert.equal((await longClient.post('/api/auth/login', { username: 'longpw', password: longPassword })).status, 200);
      const changed = await longClient.post('/api/auth/password', { currentPassword: longPassword, newPassword: 'y' });
      assert.equal(changed.status, 200);
      assert.equal((await new Client(base).post('/api/auth/login', { username: 'longpw', password: 'y' })).status, 200);

      const reset = await admin.post('/api/users/' + long.data.user.id + '/password', { newPassword: 'z'.repeat(500) });
      assert.equal(reset.status, 200);
      assert.equal((await new Client(base).post('/api/auth/login', { username: 'longpw', password: 'z'.repeat(500) })).status, 200);
    } finally { await stop(server); }
  } finally { fs.rmSync(dataDir, { recursive: true, force: true }); }
});

test('reset, export/import and snapshots protect destructive actions, including user deletion', async () => {
  const dataDir = tempDir();
  try {
    const { server, base } = await start(dataDir, { reminderIntervalMs: 0 });
    try {
      const admin = new Client(base);
      const user = await setupAdmin(admin);
      const dir = userDir(dataDir, user.id);
      const initial = (await admin.get('/api/state')).data;
      const habitState = H.addHabit(initial.state, { id: 'gym', name: 'Gym', target: 2, unit: 'sets', color: '#a9b665' }).state;
      habitState.log = { '2026-12-29': { gym: 2, reading: 1 } };
      habitState.notes = { '2026-12-29': 'good day' };
      const saved = await admin.put('/api/state', { state: habitState, settings: { theme: 'nord', mode: 'light' }, baseRevision: initial.revision, asOf: '2026-12-29' });
      assert.equal(saved.status, 200);

      // export returns a valid backup with the full state/settings
      const exp = await admin.request('GET', '/api/export');
      assert.equal(exp.status, 200);
      assert.match(exp.headers.get('content-disposition'), /attachment; filename="reckoner-habits-narla-/);
      const backup = JSON.parse(exp.text);
      assert.equal(backup.format, 'reckoner-habits-backup');
      assert.equal(backup.version, 1);
      assert.equal(backup.state.habits.length, 6);
      assert.equal(backup.state.habits.some((h) => h.id === 'gym'), true);
      assert.equal(backup.settings.theme, 'nord');

      // CSV export bundles the user's data files as a standard stored zip
      assert.equal((await new Client(base).get('/api/export/csv')).status, 401);
      const csvExp = await admin.getBuffer('/api/export/csv');
      assert.equal(csvExp.status, 200);
      assert.match(csvExp.headers.get('content-type'), /application\/zip/);
      assert.match(csvExp.headers.get('content-disposition'), /attachment; filename="reckoner-habits-narla-.*-csv\.zip"/);
      const bundle = parseStoredZip(csvExp.buffer);
      assert.deepEqual(Object.keys(bundle).sort(), ['habits.csv', 'log.csv', 'notes.csv', 'pauses.csv', 'todos.csv']);
      assert.match(bundle['habits.csv'].data.toString('utf8'), /gym,Gym/);
      assert.match(bundle['notes.csv'].data.toString('utf8'), /good day/);
      assert.match(bundle['log.csv'].data.toString('utf8'), /2026-12-29,gym,2/);
      assert.equal(csv.parseObjects(bundle['pauses.csv'].data.toString('utf8')).length, 0);
      assert.equal(csv.parseObjects(bundle['todos.csv'].data.toString('utf8')).length, 0);

      // reset: stale revision rejected, auto snapshot created
      assert.equal((await admin.post('/api/reset', { baseRevision: 'stale' })).status, 409);
      const reset = await admin.post('/api/reset', { baseRevision: saved.data.revision, asOf: '2026-12-29' });
      assert.equal(reset.status, 200);
      assert.equal(reset.data.state.habits.length, 5);
      assert.equal(reset.data.state.habits.some((h) => h.id === 'gym'), false);
      assert.equal(reset.data.settings.theme, 'nord'); // reset keeps current theme/settings
      const list1 = (await admin.get('/api/snapshots')).data.snapshots;
      assert.equal(list1.length, 1);
      assert.match(list1[0].reason, /reset/i);
      const snap1 = JSON.parse(fs.readFileSync(path.join(dir, 'snapshots', list1[0].id + '.json'), 'utf8'));
      assert.equal(snap1.state.habits.some((h) => h.id === 'gym'), true);
      assert.equal(snap1.state.notes['2026-12-29'], 'good day');

      // manual snapshot
      const manual = await admin.post('/api/snapshots', { reason: 'before experiment' });
      assert.equal(manual.status, 201);
      assert.equal(manual.data.snapshot.reason, 'before experiment');
      const list2 = (await admin.get('/api/snapshots')).data.snapshots;
      assert.equal(list2.length, 2);

      const revised = (await admin.get('/api/state')).data;
      const modified = structuredClone(revised.state);
      modified.todos = [{ id: 'temp', text: 'temporary', done: false, createdAt: 1 }];
      await admin.put('/api/state', { state: modified, settings: revised.settings, baseRevision: revised.revision, asOf: '2026-12-29' });

      // import: validation, stale revision, success with pre-import snapshot
      assert.equal((await admin.post('/api/import', { backup: { format: 'nope' }, baseRevision: revised.revision })).status, 400);
      const current = (await admin.get('/api/state')).data;
      assert.equal((await admin.post('/api/import', { backup, baseRevision: 'stale' })).status, 409);
      const imported = await admin.post('/api/import', { backup, baseRevision: current.revision });
      assert.equal(imported.status, 200);
      assert.equal(imported.data.state.habits.some((h) => h.id === 'gym'), true);
      assert.equal(imported.data.state.notes['2026-12-29'], 'good day');
      const afterImport = (await admin.get('/api/snapshots')).data.snapshots;
      assert.equal(afterImport.length, 3);
      assert.match(afterImport[0].reason, /import/i);

      // restore snapshot: stale revision rejected, current state auto-snapshotted before overwrite
      assert.equal((await admin.post('/api/snapshots/' + list2[0].id + '/restore', { baseRevision: 'stale' })).status, 409);
      assert.equal((await admin.post('/api/snapshots/missing/restore', { baseRevision: imported.data.revision })).status, 404);
      const restored = await admin.post('/api/snapshots/' + list1[0].id + '/restore', { baseRevision: imported.data.revision });
      assert.equal(restored.status, 200);
      assert.equal(restored.data.state.habits.some((h) => h.id === 'gym'), true);
      const afterRestore = (await admin.get('/api/snapshots')).data.snapshots;
      assert.equal(afterRestore.length, 4);
      assert.match(afterRestore[0].reason, /restoring snapshot/i);

      // deleting a user writes a deleted-user safety snapshot outside their folder before removing it
      const created = await admin.post('/api/users', { username: 'bob', password: 'bobpassword1', role: 'user' });
      const bob = created.data.user;
      const bobClient = new Client(base);
      await bobClient.post('/api/auth/login', { username: 'bob', password: 'bobpassword1' });
      const bobState = (await bobClient.get('/api/state')).data;
      const bobEdited = structuredClone(bobState.state);
      bobEdited.todos = [{ id: 'b1', text: 'bob keeps this', done: false, createdAt: 3 }];
      await bobClient.put('/api/state', { state: bobEdited, settings: bobState.settings, baseRevision: bobState.revision, asOf: '2026-12-29' });
      assert.equal(fs.existsSync(userDir(dataDir, bob.id)), true);
      const removed = await admin.del('/api/users/' + bob.id);
      assert.equal(removed.status, 200);
      assert.match(removed.data.snapshot, /^deleted-/);
      assert.equal(fs.existsSync(userDir(dataDir, bob.id)), false);
      const deletedFile = path.join(dataDir, 'snapshots', removed.data.snapshot + '.json');
      const deletedSnap = JSON.parse(fs.readFileSync(deletedFile, 'utf8'));
      assert.equal(deletedSnap.user.username, 'bob');
      assert.equal(deletedSnap.deletedBy, 'narla');
      assert.equal(deletedSnap.state.todos[0].text, 'bob keeps this');
    } finally { await stop(server); }
  } finally { fs.rmSync(dataDir, { recursive: true, force: true }); }
});

test('reminder scheduler sends ntfy/webhook once per scheduled time and only for unfinished required habits', async () => {
  const received = [];
  const hook = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      received.push({ url: req.url, headers: req.headers, body });
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('ok');
    });
  });
  await new Promise((resolve) => hook.listen(0, '127.0.0.1', resolve));
  const hookBase = 'http://127.0.0.1:' + hook.address().port;
  const dataDir = tempDir();
  try {
    const { server, base } = await start(dataDir, { reminderIntervalMs: 0 });
    try {
      const admin = new Client(base);
      const user = await setupAdmin(admin);
      const initial = (await admin.get('/api/state')).data;
      const state = structuredClone(initial.state);
      state.habits.forEach((h) => { h.startDate = '2026-01-01'; });
      state.log = { '2026-12-29': { reading: 1 } }; // 1 of 5 done on that date
      const settings = settingsWith({
        timezone: 'UTC', reminderEnabled: true, reminderTime: '09:00',
        reminderUrl: hookBase + '/topic', reminderType: 'ntfy'
      });
      const saved = await admin.put('/api/state', { state, settings, baseRevision: initial.revision, asOf: '2026-12-29' });
      assert.equal(saved.status, 200);

      // wrong time -> nothing; right time -> one ntfy POST
      assert.deepEqual(await server.checkReminders(new Date('2026-12-29T08:59:00Z')), []);
      assert.deepEqual(await server.checkReminders(new Date('2026-12-29T09:00:10Z')), ['narla']);
      assert.equal(received.length, 1);
      assert.equal(received[0].url, '/topic');
      assert.equal(received[0].headers.title, 'reckoner / habits');
      assert.match(received[0].body, /1 of 5/);
      assert.match(received[0].body, /Journalling/);
      assert.doesNotMatch(received[0].body, /Reading/);
      assert.equal(fs.readFileSync(path.join(userDir(dataDir, user.id), '.reminder_last'), 'utf8').trim(), '2026-12-29|09:00');

      // same local date/time is deduplicated; a different minute is not the schedule
      assert.deepEqual(await server.checkReminders(new Date('2026-12-29T09:00:40Z')), []);
      assert.deepEqual(await server.checkReminders(new Date('2026-12-29T09:01:00Z')), []);
      assert.equal(received.length, 1);

      // webhook type, different time; complete the remaining habits first -> skipped
      const settings2 = Object.assign({}, saved.data.settings, { reminderTime: '10:15', reminderUrl: hookBase + '/hook', reminderType: 'webhook' });
      let next = await admin.put('/api/state', { state: saved.data.state, settings: settings2, baseRevision: saved.data.revision, asOf: '2026-12-29' });
      assert.equal(next.status, 200);
      const completeState = structuredClone(next.data.state);
      completeState.log['2026-12-29'] = { reading: 1, journalling: 1, skipping: 1000, assignments: 120, studying: 120 };
      next = await admin.put('/api/state', { state: completeState, settings: next.data.settings, baseRevision: next.data.revision, asOf: '2026-12-29' });
      assert.deepEqual(await server.checkReminders(new Date('2026-12-29T10:15:00Z')), []);
      assert.equal(received.length, 1);

      // incomplete again at another reminder time -> JSON webhook
      const partialState = structuredClone(next.data.state);
      partialState.log['2026-12-29'] = { reading: 1 };
      const settings3 = Object.assign({}, next.data.settings, { reminderTime: '11:00' });
      next = await admin.put('/api/state', { state: partialState, settings: settings3, baseRevision: next.data.revision, asOf: '2026-12-29' });
      assert.equal(next.status, 200);
      assert.deepEqual(await server.checkReminders(new Date('2026-12-29T11:00:00Z')), ['narla']);
      assert.equal(received.length, 2);
      assert.equal(received[1].url, '/hook');
      assert.match(received[1].headers['content-type'], /application\/json/);
      const payload = JSON.parse(received[1].body);
      assert.equal(payload.username, 'narla');
      assert.equal(payload.date, '2026-12-29');
      assert.equal(payload.total, 5);
      assert.equal(payload.done, 1);
      assert.deepEqual(payload.due, ['Journalling', 'Skipping', 'Assignments', 'Studying']);

      // disabled or missing URL sends nothing
      const off = await admin.put('/api/state', { state: next.data.state, settings: Object.assign({}, next.data.settings, { reminderEnabled: false, reminderTime: '12:00' }), baseRevision: next.data.revision, asOf: '2026-12-29' });
      assert.equal(off.status, 200);
      assert.deepEqual(await server.checkReminders(new Date('2026-12-29T12:00:00Z')), []);
      assert.equal(received.length, 2);
    } finally { await stop(server); }
  } finally {
    await new Promise((resolve) => hook.close(resolve));
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
