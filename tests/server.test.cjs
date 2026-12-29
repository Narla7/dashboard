const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const H = require('../habits.js');
const csv = require('../csv.js');
const { createServer, openStore, hashPassword, verifyPassword } = require('../server.js');

const ADMIN = { username: 'narla', displayName: 'Narla', password: 'correct horse battery' };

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
      const before = await admin.post('/api/auth/setup', { username: 'Narla', password: 'short' });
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
      assert.deepEqual(fs.readdirSync(dir).sort(), ['habits.csv', 'log.csv', 'settings.csv', 'streaks.csv', 'todos.csv', '.import_pending'].sort());
      assert.equal(readCsv(dir, 'habits.csv').length, 5);
      assert.deepEqual(readCsv(dir, 'settings.csv'), [{ key: 'theme', value: 'reckoner' }, { key: 'mode', value: 'dark' }]);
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
      assert.deepEqual(again.data.settings, { theme: 'nord', mode: 'light' });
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
      assert.equal((await admin.post('/api/users', { username: 'bob', password: 'short' })).status, 400);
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
      assert.deepEqual(stateB.settings, { theme: 'reckoner', mode: 'dark' });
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
      assert.deepEqual(adminAgain.settings, { theme: 'gruvbox', mode: 'dark' });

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
      assert.equal((await admin.put('/api/state', 'x'.repeat(1100000), { raw: true })).status, 413);

      let state = H.sanitizeState(null);
      const added = H.addHabit(state, { id: 'water', name: 'Water, "sparkling"', target: 8, step: 2, unit: 'glasses', color: '#7AA2F7' });
      state = added.state;
      state.log = {
        '2026-12-28': { reading: 1, journalling: 1, skipping: 1000, assignments: 120, studying: 120, water: 8 },
        '2026-12-29': { reading: 1, water: 8 }
      };
      state.todos = [{ id: 't1', text: 'Buy milk, "oat"', done: false, createdAt: 1767000000000 }, { id: 't2', text: 'Line\nbreak', done: true, createdAt: 1767000000001 }];
      const saved = await admin.put('/api/state', { state, settings: { theme: 'everforest', mode: 'light' }, baseRevision: revision, asOf: '2026-12-29' });
      assert.equal(saved.status, 200);
      assert.deepEqual(saved.data.settings, { theme: 'everforest', mode: 'light' });
      assert.equal(readCsv(dir, 'habits.csv').length, 6);
      assert.equal(readCsv(dir, 'habits.csv')[5].name, 'Water, "sparkling"');
      assert.deepEqual(readCsv(dir, 'todos.csv'), [
        { id: 't1', text: 'Buy milk, "oat"', done: 'false', created_at: '1767000000000' },
        { id: 't2', text: 'Line\nbreak', done: 'true', created_at: '1767000000001' }
      ]);
      assert.equal(readCsv(dir, 'log.csv').length, 8);
      assert.deepEqual(readCsv(dir, 'settings.csv'), [{ key: 'theme', value: 'everforest' }, { key: 'mode', value: 'light' }]);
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
      const expected = H.sanitizeState(messy.state);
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
      assert.deepEqual(again.data.settings, { theme: 'mono', mode: 'light' });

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
      assert.deepEqual(state.settings, { theme: 'nord', mode: 'light' });
      assert.equal(state.legacyImport, false); // real data existed, so don't import browser leftovers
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
