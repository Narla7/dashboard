/* reckoner / habits — dependency-free Node server.
   Serves the static dashboard, handles accounts/sessions, and persists each user's data as CSV files
   under DATA_DIR/users/<userId>/ (DATA_DIR defaults to ./data locally and /data in Docker). */
'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const H = require('./habits.js');
const csv = require('./csv.js');

const THEMES = ['reckoner', 'catppuccin', 'gruvbox', 'everforest', 'nord', 'mono'];
const MODES = ['dark', 'light'];
const ROLES = ['admin', 'user'];
const DEFAULT_SETTINGS = Object.freeze({ theme: 'reckoner', mode: 'dark' });
const CORE_FILES = ['habits.csv', 'log.csv', 'todos.csv', 'settings.csv'];
const STREAKS_FILE = 'streaks.csv';
const USERS_FILE = 'users.csv';
const USERS_DIR = 'users';
const IMPORT_MARKER = '.import_pending';
const SESSION_SECRET_FILE = '.session_secret';
const SESSION_COOKIE = 'rh_session';
const SESSION_TTL_SECONDS = 30 * 24 * 60 * 60;
const MAX_BODY_BYTES = 1_000_000;
const MIN_PASSWORD = 8;
const MAX_PASSWORD = 200;
const USERNAME_RE = /^[a-z0-9][a-z0-9._-]{2,23}$/;
const MAX_LOGIN_FAILURES = 8;
const LOGIN_WINDOW_MS = 10 * 60 * 1000;
const LOGIN_BLOCK_MS = 5 * 60 * 1000;
const CSP = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'";

const STATIC_FILES = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/index.html': ['index.html', 'text/html; charset=utf-8'],
  '/styles.css': ['styles.css', 'text/css; charset=utf-8'],
  '/app.js': ['app.js', 'application/javascript; charset=utf-8'],
  '/habits.js': ['habits.js', 'application/javascript; charset=utf-8'],
  '/assets/arch.svg': ['assets/arch.svg', 'image/svg+xml'],
  '/assets/fonts/JetBrainsMono-Regular.woff2': ['assets/fonts/JetBrainsMono-Regular.woff2', 'font/woff2'],
  '/assets/fonts/JetBrainsMono-Medium.woff2': ['assets/fonts/JetBrainsMono-Medium.woff2', 'font/woff2'],
  '/assets/fonts/JetBrainsMono-Bold.woff2': ['assets/fonts/JetBrainsMono-Bold.woff2', 'font/woff2'],
  '/assets/fonts/JetBrainsMono-ExtraBold.woff2': ['assets/fonts/JetBrainsMono-ExtraBold.woff2', 'font/woff2'],
  '/assets/fonts/OFL.txt': ['assets/fonts/OFL.txt', 'text/plain; charset=utf-8']
};

/* ---------- settings + CSV store (one per user) ---------- */

function normalizeSettingsBase(fallback) {
  const source = fallback && typeof fallback === 'object' ? fallback : {};
  return {
    theme: typeof source.theme === 'string' && THEMES.indexOf(source.theme) !== -1 ? source.theme : DEFAULT_SETTINGS.theme,
    mode: typeof source.mode === 'string' && MODES.indexOf(source.mode) !== -1 ? source.mode : DEFAULT_SETTINGS.mode
  };
}

function normalizeSettings(input, fallback) {
  const fb = normalizeSettingsBase(fallback);
  const source = input && typeof input === 'object' ? input : {};
  return {
    theme: typeof source.theme === 'string' && THEMES.indexOf(source.theme) !== -1 ? source.theme : fb.theme,
    mode: typeof source.mode === 'string' && MODES.indexOf(source.mode) !== -1 ? source.mode : fb.mode
  };
}

function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(stableStringify).join(',') + ']';
  return '{' + Object.keys(value).sort().map(function (k) {
    return JSON.stringify(k) + ':' + stableStringify(value[k]);
  }).join(',') + '}';
}

function revisionOf(state, settings) {
  return crypto.createHash('sha256').update(stableStringify({ state: state, settings: settings })).digest('hex').slice(0, 24);
}

function readCsvObjects(file) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); }
  catch (err) {
    if (err && err.code === 'ENOENT') return null;
    throw err;
  }
  return csv.parseObjects(text);
}

function loadState(dataDir) {
  const raw = {};
  const habitRows = readCsvObjects(path.join(dataDir, 'habits.csv'));
  if (habitRows !== null) {
    raw.habits = habitRows.map(function (r) {
      return { id: r.id, name: r.name, note: r.note, target: r.target, step: r.step, unit: r.unit, color: r.color };
    });
  }

  const logRows = readCsvObjects(path.join(dataDir, 'log.csv'));
  if (logRows !== null) {
    const log = {};
    logRows.forEach(function (r) {
      if (!r.date || !r.habit_id) return;
      const value = Number(r.value);
      if (!Number.isFinite(value) || value <= 0) return;
      if (!log[r.date]) log[r.date] = {};
      log[r.date][r.habit_id] = (log[r.date][r.habit_id] || 0) + value;
    });
    raw.log = log;
  }

  const todoRows = readCsvObjects(path.join(dataDir, 'todos.csv'));
  if (todoRows !== null) {
    raw.todos = todoRows.map(function (r) {
      return {
        id: r.id,
        text: r.text,
        done: String(r.done).toLowerCase() === 'true' || String(r.done) === '1',
        createdAt: Number(r.created_at)
      };
    });
  }

  // raw.habits stays undefined when habits.csv is absent so sanitizeState uses the default five.
  return H.sanitizeState(raw);
}

function loadSettings(dataDir) {
  const rows = readCsvObjects(path.join(dataDir, 'settings.csv'));
  const obj = {};
  if (rows) rows.forEach(function (r) { if (r.key) obj[r.key] = r.value; });
  return normalizeSettings(obj, DEFAULT_SETTINGS);
}

function filesFor(state, settings, asOfKey) {
  const normalizedSettings = normalizeSettings(settings, DEFAULT_SETTINGS);
  const ref = (typeof asOfKey === 'string' && H.parseKey(asOfKey)) ? asOfKey : H.dateKey(new Date());

  const habitRows = [['id', 'name', 'note', 'target', 'step', 'unit', 'color']];
  state.habits.forEach(function (h) {
    habitRows.push([h.id, h.name, h.note, h.target, h.step, h.unit, h.color]);
  });

  const logRows = [['date', 'habit_id', 'value']];
  Object.keys(state.log).sort().forEach(function (date) {
    const entry = state.log[date] || {};
    state.habits.forEach(function (h) {
      const value = Number(entry[h.id]);
      if (Number.isFinite(value) && value > 0) logRows.push([date, h.id, value]);
    });
  });

  const todoRows = [['id', 'text', 'done', 'created_at']];
  state.todos.forEach(function (t) {
    todoRows.push([t.id, t.text, t.done ? 'true' : 'false', t.createdAt]);
  });

  const settingRows = [['key', 'value'], ['theme', normalizedSettings.theme], ['mode', normalizedSettings.mode]];

  const streakRows = [['as_of', 'scope', 'habit_id', 'name', 'current_streak', 'best_streak', 'total_days_done']];
  H.buildStreakRows(state.habits, state.log, ref).forEach(function (r) {
    streakRows.push([r.as_of, r.scope, r.habit_id, r.name, r.current_streak, r.best_streak, r.total_days_done]);
  });

  return {
    'habits.csv': csv.stringify(habitRows),
    'log.csv': csv.stringify(logRows),
    'todos.csv': csv.stringify(todoRows),
    'settings.csv': csv.stringify(settingRows),
    'streaks.csv': csv.stringify(streakRows)
  };
}

/* Stage every file as a temp file first, then rename them into place. */
function writeFiles(dataDir, files) {
  const staged = [];
  try {
    Object.keys(files).forEach(function (name) {
      const target = path.join(dataDir, name);
      const tmp = target + '.tmp-' + process.pid + '-' + crypto.randomBytes(4).toString('hex');
      const fd = fs.openSync(tmp, 'w', 0o644);
      try {
        fs.writeFileSync(fd, files[name], 'utf8');
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      staged.push({ tmp: tmp, target: target });
    });
    staged.forEach(function (s) { fs.renameSync(s.tmp, s.target); });
  } catch (err) {
    staged.forEach(function (s) { try { fs.unlinkSync(s.tmp); } catch (e) { /* already renamed or gone */ } });
    throw err;
  }
}

function openStore(dataDir) {
  fs.mkdirSync(dataDir, { recursive: true });

  const coreExisted = CORE_FILES.some(function (name) { return fs.existsSync(path.join(dataDir, name)); });
  let state = loadState(dataDir);
  let settings = loadSettings(dataDir);
  let fresh = !coreExisted;
  let revision = revisionOf(state, settings);

  // Create any missing core CSVs and always refresh the derived streaks snapshot.
  const bootFiles = filesFor(state, settings, H.dateKey(new Date()));
  const toWrite = {};
  CORE_FILES.forEach(function (name) {
    if (!fs.existsSync(path.join(dataDir, name))) toWrite[name] = bootFiles[name];
  });
  toWrite[STREAKS_FILE] = bootFiles[STREAKS_FILE];
  writeFiles(dataDir, toWrite);

  function snapshot() {
    return { state: structuredClone(state), settings: Object.assign({}, settings), revision: revision, fresh: fresh };
  }

  return {
    dataDir: dataDir,
    snapshot: snapshot,
    save: function (nextState, nextSettings, asOfKey) {
      const normalizedState = H.sanitizeState(nextState);
      const normalizedSettings = normalizeSettings(nextSettings, settings);
      writeFiles(dataDir, filesFor(normalizedState, normalizedSettings, asOfKey));
      state = normalizedState;
      settings = normalizedSettings;
      revision = revisionOf(state, settings);
      fresh = false;
      return snapshot();
    }
  };
}

/* ---------- users + passwords ---------- */

class HttpError extends Error {
  constructor(status, message, headers) {
    super(message);
    this.status = status;
    this.headers = headers || null;
  }
}

function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(password, salt, 64);
  return 'scrypt$' + salt.toString('hex') + '$' + hash.toString('hex');
}

function verifyPassword(password, stored) {
  if (typeof stored !== 'string') return false;
  const parts = stored.split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  let salt;
  let expected;
  try {
    salt = Buffer.from(parts[1], 'hex');
    expected = Buffer.from(parts[2], 'hex');
  } catch (err) {
    return false;
  }
  if (!salt.length || !expected.length) return false;
  const actual = crypto.scryptSync(password, salt, expected.length);
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}

function loadUsers(dataDir) {
  const rows = readCsvObjects(path.join(dataDir, USERS_FILE));
  if (!rows) return [];
  const out = [];
  rows.forEach(function (r) {
    if (!r || !r.id || !r.username || !r.password_hash) return;
    if (ROLES.indexOf(r.role) === -1) return;
    out.push({
      id: r.id,
      username: r.username,
      displayName: r.display_name || r.username,
      passwordHash: r.password_hash,
      role: r.role,
      createdAt: Number(r.created_at) || 0
    });
  });
  return out;
}

function saveUsers(dataDir, users) {
  fs.mkdirSync(dataDir, { recursive: true });
  const rows = [['id', 'username', 'display_name', 'password_hash', 'role', 'created_at']];
  users.forEach(function (u) {
    rows.push([u.id, u.username, u.displayName, u.passwordHash, u.role, u.createdAt]);
  });
  writeFiles(dataDir, { [USERS_FILE]: csv.stringify(rows) });
  try { fs.chmodSync(path.join(dataDir, USERS_FILE), 0o600); } catch (err) { /* best effort */ }
}

function publicUser(user) {
  return { id: user.id, username: user.username, displayName: user.displayName, role: user.role, createdAt: user.createdAt };
}

function newUserId(existing) {
  let id;
  do { id = 'u' + crypto.randomBytes(6).toString('hex'); } while (existing.some(function (u) { return u.id === id; }));
  return id;
}

function validateNewUser(input, users, forcedRole) {
  const raw = input && typeof input === 'object' ? input : {};
  const username = typeof raw.username === 'string' ? raw.username.trim().toLowerCase() : '';
  if (!USERNAME_RE.test(username)) {
    return { error: 'Username must be 3–24 characters of lowercase letters, numbers, dots, dashes or underscores, starting with a letter or number.' };
  }
  if (users.some(function (u) { return u.username === username; })) return { error: 'That username is already taken.' };
  const displayRaw = typeof raw.displayName === 'string' ? raw.displayName.trim().replace(/\s+/g, ' ') : '';
  if (displayRaw.length > 40) return { error: 'Display name must be 40 characters or fewer.' };
  const password = typeof raw.password === 'string' ? raw.password : '';
  if (password.length < MIN_PASSWORD) return { error: 'Password must be at least ' + MIN_PASSWORD + ' characters.' };
  if (password.length > MAX_PASSWORD) return { error: 'Password must be ' + MAX_PASSWORD + ' characters or fewer.' };
  let role;
  if (forcedRole) role = forcedRole;
  else if (raw.role === undefined || raw.role === null || raw.role === '') role = 'user';
  else if (ROLES.indexOf(raw.role) !== -1) role = raw.role;
  else return { error: 'Role must be user or admin.' };
  return { error: null, username: username, displayName: displayRaw || username, password: password, role: role };
}

/* ---------- sessions ---------- */

function loadSessionSecret(dataDir) {
  if (process.env.SESSION_SECRET) return process.env.SESSION_SECRET;
  const file = path.join(dataDir, SESSION_SECRET_FILE);
  try { return fs.readFileSync(file, 'utf8').trim(); }
  catch (err) { if (!err || err.code !== 'ENOENT') throw err; }
  const secret = crypto.randomBytes(32).toString('hex');
  try {
    fs.writeFileSync(file, secret + '\n', { mode: 0o600, flag: 'wx' });
    return secret;
  } catch (err) {
    if (err && err.code === 'EEXIST') return fs.readFileSync(file, 'utf8').trim();
    throw err;
  }
}

function passwordFingerprint(user) {
  return crypto.createHash('sha256').update(user.passwordHash).digest('hex').slice(0, 16);
}

function signSession(user, secret, nowSeconds) {
  const exp = (nowSeconds || Math.floor(Date.now() / 1000)) + SESSION_TTL_SECONDS;
  const payload = user.id + '.' + exp + '.' + passwordFingerprint(user);
  const sig = crypto.createHmac('sha256', secret).update(payload).digest('base64url');
  return payload + '.' + sig;
}

function verifySessionToken(token, users, secret) {
  if (typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 4) return null;
  const id = parts[0];
  const exp = Number(parts[1]);
  const fp = parts[2];
  const sig = parts[3];
  if (!Number.isFinite(exp) || exp <= Math.floor(Date.now() / 1000)) return null;
  const user = users.find(function (u) { return u.id === id; });
  if (!user || passwordFingerprint(user) !== fp) return null;
  const expected = crypto.createHmac('sha256', secret).update(id + '.' + parts[1] + '.' + fp).digest('base64url');
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  return user;
}

function parseCookies(header) {
  const out = {};
  String(header || '').split(';').forEach(function (part) {
    const eq = part.indexOf('=');
    if (eq < 0) return;
    const key = part.slice(0, eq).trim();
    if (!key) return;
    const raw = part.slice(eq + 1).trim();
    try { out[key] = decodeURIComponent(raw); } catch (err) { out[key] = raw; }
  });
  return out;
}

function sessionCookie(token, clear, secure) {
  return SESSION_COOKIE + '=' + (clear ? '' : token) + '; HttpOnly; SameSite=Strict; Path=/; Max-Age=' +
    (clear ? 0 : SESSION_TTL_SECONDS) + (secure ? '; Secure' : '');
}

/* ---------- HTTP helpers ---------- */

function sendJson(res, status, data, extraHeaders) {
  const body = JSON.stringify(data);
  res.writeHead(status, Object.assign({
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store'
  }, extraHeaders || {}));
  res.end(body);
}

function sendText(res, status, body, contentType, extraHeaders) {
  const buf = Buffer.from(body, 'utf8');
  res.writeHead(status, Object.assign({
    'Content-Type': contentType || 'text/plain; charset=utf-8',
    'Content-Length': buf.length
  }, extraHeaders || {}));
  res.end(buf);
}

function readJsonBody(req) {
  return new Promise(function (resolve, reject) {
    let size = 0;
    let tooLarge = false;
    const chunks = [];
    req.on('data', function (chunk) {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) { tooLarge = true; chunks.length = 0; return; }
      if (!tooLarge) chunks.push(chunk);
    });
    req.on('end', function () {
      if (tooLarge) return reject(new HttpError(413, 'Request body too large'));
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || 'null'));
      } catch (err) {
        reject(new HttpError(400, 'Invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

function isSameOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return true;
  try {
    const parsed = new URL(origin);
    const host = req.headers.host;
    return !!host && parsed.host === host;
  } catch (err) {
    return false;
  }
}

function createServer(options) {
  const opts = options || {};
  const dataDir = path.resolve(opts.dataDir || process.env.DATA_DIR || path.join(__dirname, 'data'));
  const publicDir = path.resolve(opts.publicDir || __dirname);
  const usersDir = path.join(dataDir, USERS_DIR);
  const cookieSecure = process.env.COOKIE_SECURE === '1' || opts.cookieSecure === true;

  fs.mkdirSync(dataDir, { recursive: true });
  if (!fs.existsSync(path.join(dataDir, USERS_FILE))) saveUsers(dataDir, []);
  let users = loadUsers(dataDir);
  const secret = loadSessionSecret(dataDir);
  const stores = new Map();
  const loginAttempts = new Map();

  function userDir(id) { return path.join(usersDir, id); }
  function markerPath(id) { return path.join(userDir(id), IMPORT_MARKER); }
  function hasImportMarker(id) { return fs.existsSync(markerPath(id)); }
  function clearImportMarker(id) { try { fs.rmSync(markerPath(id), { force: true }); } catch (err) { /* ignore */ } }

  function getStore(userId) {
    let store = stores.get(userId);
    if (!store) {
      store = openStore(userDir(userId));
      stores.set(userId, store);
    }
    return store;
  }

  function authUser(req) {
    const cookies = parseCookies(req.headers.cookie);
    return verifySessionToken(cookies[SESSION_COOKIE], users, secret);
  }

  function requireUser(req) {
    const user = authUser(req);
    if (!user) throw new HttpError(401, 'Not signed in.');
    return user;
  }

  function requireAdmin(req) {
    const user = requireUser(req);
    if (user.role !== 'admin') throw new HttpError(403, 'Admin access required.');
    return user;
  }

  function loginKey(req, username) {
    return (req.socket && req.socket.remoteAddress ? req.socket.remoteAddress : '') + '|' + username;
  }

  function rateLimitRemaining(key) {
    const entry = loginAttempts.get(key);
    if (!entry) return 0;
    const now = Date.now();
    if (entry.blockedUntil && entry.blockedUntil > now) return Math.ceil((entry.blockedUntil - now) / 1000);
    if (now - entry.firstAt > LOGIN_WINDOW_MS) loginAttempts.delete(key);
    return 0;
  }

  function recordLoginFailure(key) {
    const now = Date.now();
    let entry = loginAttempts.get(key);
    if (!entry || now - entry.firstAt > LOGIN_WINDOW_MS) entry = { count: 0, firstAt: now, blockedUntil: 0 };
    entry.count++;
    if (entry.count >= MAX_LOGIN_FAILURES) entry.blockedUntil = now + LOGIN_BLOCK_MS;
    loginAttempts.set(key, entry);
    if (loginAttempts.size > 2000) {
      loginAttempts.forEach(function (v, k) {
        if (now - v.firstAt > LOGIN_WINDOW_MS && (!v.blockedUntil || v.blockedUntil < now)) loginAttempts.delete(k);
      });
    }
  }

  function legacyRootFilesExist() {
    return CORE_FILES.concat([STREAKS_FILE]).some(function (name) { return fs.existsSync(path.join(dataDir, name)); });
  }

  /* Move pre-accounts root CSVs into the first user's folder. If those root files are
     just untouched defaults, still allow the browser-localStorage import marker. */
  function prepareUserDirForSetup(userId) {
    const dir = userDir(userId);
    fs.mkdirSync(dir, { recursive: true });
    let importPending = true;
    if (legacyRootFilesExist()) {
      let pristine = false;
      try {
        const rootState = loadState(dataDir);
        const rootSettings = loadSettings(dataDir);
        pristine = stableStringify(rootState) === stableStringify(H.sanitizeState(null)) &&
          JSON.stringify(rootSettings) === JSON.stringify(DEFAULT_SETTINGS);
      } catch (err) { pristine = false; }
      CORE_FILES.concat([STREAKS_FILE]).forEach(function (name) {
        const src = path.join(dataDir, name);
        if (fs.existsSync(src)) fs.renameSync(src, path.join(dir, name));
      });
      importPending = pristine;
    }
    if (importPending) fs.writeFileSync(markerPath(userId), '1', { mode: 0o600 });
    return openStore(dir);
  }

  function stateSnapshot(user) {
    const snap = getStore(user.id).snapshot();
    snap.legacyImport = hasImportMarker(user.id);
    return snap;
  }

  function makeSessionCookie(user) {
    return sessionCookie(signSession(user, secret), false, cookieSecure);
  }

  const server = http.createServer(async function (req, res) {
    const baseHeaders = {
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'SAMEORIGIN',
      'Referrer-Policy': 'no-referrer',
      'Content-Security-Policy': CSP
    };
    try {
      const url = new URL(req.url, 'http://localhost');
      const pathname = url.pathname;
      const method = req.method || 'GET';

      if (['POST', 'PUT', 'PATCH', 'DELETE'].indexOf(method) !== -1 && pathname.indexOf('/api/') === 0 && !isSameOrigin(req)) {
        return sendJson(res, 403, { error: 'Cross-origin request blocked.' }, baseHeaders);
      }

      if (pathname === '/healthz') {
        if (method !== 'GET' && method !== 'HEAD') return sendText(res, 405, 'method not allowed\n', null, Object.assign({ Allow: 'GET, HEAD' }, baseHeaders));
        const body = 'ok\n';
        res.writeHead(200, Object.assign({ 'Content-Type': 'text/plain; charset=utf-8', 'Content-Length': Buffer.byteLength(body), 'Cache-Control': 'no-store' }, baseHeaders));
        return res.end(method === 'HEAD' ? undefined : body);
      }

      /* ----- auth ----- */

      if (pathname === '/api/auth') {
        if (method !== 'GET') return sendJson(res, 405, { error: 'Method not allowed' }, Object.assign({ Allow: 'GET' }, baseHeaders));
        const user = authUser(req);
        return sendJson(res, 200, { user: user ? publicUser(user) : null, needsSetup: users.length === 0 }, baseHeaders);
      }

      if (pathname === '/api/auth/setup') {
        if (method !== 'POST') return sendJson(res, 405, { error: 'Method not allowed' }, Object.assign({ Allow: 'POST' }, baseHeaders));
        if (users.length > 0) return sendJson(res, 403, { error: 'Setup is already complete. Sign in instead.' }, baseHeaders);
        let body;
        try { body = await readJsonBody(req); } catch (err) { return sendJson(res, err.status || 400, { error: err.message }, baseHeaders); }
        const checked = validateNewUser(body, users, 'admin');
        if (checked.error) return sendJson(res, 400, { error: checked.error }, baseHeaders);
        const id = newUserId(users);
        const user = { id: id, username: checked.username, displayName: checked.displayName, passwordHash: hashPassword(checked.password), role: 'admin', createdAt: Date.now() };
        let store;
        try { store = prepareUserDirForSetup(id); }
        catch (err) { console.error('setup failed:', err); return sendJson(res, 500, { error: 'Could not create the user data directory.' }, baseHeaders); }
        stores.set(id, store);
        users.push(user);
        try { saveUsers(dataDir, users); }
        catch (err) {
          users.pop(); stores.delete(id);
          console.error('setup failed saving users.csv:', err);
          return sendJson(res, 500, { error: 'Could not write users.csv.' }, baseHeaders);
        }
        return sendJson(res, 201, { user: publicUser(user) }, Object.assign({ 'Set-Cookie': makeSessionCookie(user) }, baseHeaders));
      }

      if (pathname === '/api/auth/login') {
        if (method !== 'POST') return sendJson(res, 405, { error: 'Method not allowed' }, Object.assign({ Allow: 'POST' }, baseHeaders));
        let body;
        try { body = await readJsonBody(req); } catch (err) { return sendJson(res, err.status || 400, { error: err.message }, baseHeaders); }
        const username = body && typeof body.username === 'string' ? body.username.trim().toLowerCase() : '';
        const password = body && typeof body.password === 'string' ? body.password : '';
        if (!username || !password) return sendJson(res, 400, { error: 'Enter your username and password.' }, baseHeaders);
        const key = loginKey(req, username);
        const wait = rateLimitRemaining(key);
        if (wait > 0) return sendJson(res, 429, { error: 'Too many attempts. Try again in ' + Math.ceil(wait / 60) + ' minute(s).' }, Object.assign({ 'Retry-After': String(wait) }, baseHeaders));
        const user = users.find(function (u) { return u.username === username; });
        let valid = false;
        if (user) valid = verifyPassword(password, user.passwordHash);
        else crypto.scryptSync(password, '0000000000000000', 64); // equalize timing for unknown usernames
        if (!valid) {
          recordLoginFailure(key);
          return sendJson(res, 401, { error: 'Incorrect username or password.' }, baseHeaders);
        }
        loginAttempts.delete(key);
        return sendJson(res, 200, { user: publicUser(user) }, Object.assign({ 'Set-Cookie': makeSessionCookie(user) }, baseHeaders));
      }

      if (pathname === '/api/auth/logout') {
        if (method !== 'POST') return sendJson(res, 405, { error: 'Method not allowed' }, Object.assign({ Allow: 'POST' }, baseHeaders));
        return sendJson(res, 200, { ok: true }, Object.assign({ 'Set-Cookie': sessionCookie('', true, cookieSecure) }, baseHeaders));
      }

      /* ----- per-user state ----- */

      if (pathname === '/api/state') {
        if (method === 'GET') {
          const user = requireUser(req);
          return sendJson(res, 200, stateSnapshot(user), baseHeaders);
        }
        if (method === 'PUT') {
          const user = requireUser(req);
          let body;
          try { body = await readJsonBody(req); }
          catch (err) { return sendJson(res, err.status || 400, { error: err.message }, baseHeaders); }
          if (!body || typeof body !== 'object' || !body.state || typeof body.state !== 'object' || Array.isArray(body.state)) {
            return sendJson(res, 400, { error: 'Expected { state, settings, baseRevision, asOf }' }, baseHeaders);
          }
          const store = getStore(user.id);
          const current = store.snapshot();
          if (typeof body.baseRevision !== 'string' || body.baseRevision !== current.revision) {
            const latest = stateSnapshot(user);
            latest.error = 'Data changed on the server since this page loaded.';
            return sendJson(res, 409, latest, baseHeaders);
          }
          const nextSettings = normalizeSettings(body.settings, current.settings);
          let saved;
          try { saved = store.save(body.state, nextSettings, body.asOf); }
          catch (err) {
            console.error('save failed:', err);
            return sendJson(res, 500, { error: 'Could not write CSV files' }, baseHeaders);
          }
          clearImportMarker(user.id);
          saved.legacyImport = false;
          return sendJson(res, 200, saved, baseHeaders);
        }
        return sendJson(res, 405, { error: 'Method not allowed' }, Object.assign({ Allow: 'GET, PUT' }, baseHeaders));
      }

      /* ----- admin: users ----- */

      if (pathname === '/api/users') {
        if (method === 'GET') {
          requireAdmin(req);
          const list = users.map(function (u) {
            let habitCount = null;
            try { habitCount = getStore(u.id).snapshot().state.habits.length; } catch (err) { habitCount = null; }
            return Object.assign(publicUser(u), { habitCount: habitCount });
          });
          return sendJson(res, 200, { users: list }, baseHeaders);
        }
        if (method === 'POST') {
          requireAdmin(req);
          let body;
          try { body = await readJsonBody(req); } catch (err) { return sendJson(res, err.status || 400, { error: err.message }, baseHeaders); }
          const checked = validateNewUser(body, users);
          if (checked.error) return sendJson(res, 400, { error: checked.error }, baseHeaders);
          const id = newUserId(users);
          const user = { id: id, username: checked.username, displayName: checked.displayName, passwordHash: hashPassword(checked.password), role: checked.role, createdAt: Date.now() };
          let store;
          try { store = openStore(userDir(id)); }
          catch (err) { console.error('could not create user dir:', err); return sendJson(res, 500, { error: 'Could not create the user data directory.' }, baseHeaders); }
          stores.set(id, store);
          users.push(user);
          try { saveUsers(dataDir, users); }
          catch (err) {
            users.pop(); stores.delete(id);
            try { fs.rmSync(userDir(id), { recursive: true, force: true }); } catch (e) { /* ignore */ }
            console.error('could not save users.csv:', err);
            return sendJson(res, 500, { error: 'Could not write users.csv.' }, baseHeaders);
          }
          return sendJson(res, 201, { user: Object.assign(publicUser(user), { habitCount: store.snapshot().state.habits.length }) }, baseHeaders);
        }
        return sendJson(res, 405, { error: 'Method not allowed' }, Object.assign({ Allow: 'GET, POST' }, baseHeaders));
      }

      const userMatch = pathname.match(/^\/api\/users\/([A-Za-z0-9_-]+)$/);
      if (userMatch) {
        const acting = requireAdmin(req);
        if (method !== 'DELETE') return sendJson(res, 405, { error: 'Method not allowed' }, Object.assign({ Allow: 'DELETE' }, baseHeaders));
        const targetId = userMatch[1];
        const target = users.find(function (u) { return u.id === targetId; });
        if (!target) return sendJson(res, 404, { error: 'User not found.' }, baseHeaders);
        if (target.id === acting.id) return sendJson(res, 400, { error: "You can't remove your own account." }, baseHeaders);
        if (target.role === 'admin' && users.filter(function (u) { return u.role === 'admin'; }).length <= 1) {
          return sendJson(res, 400, { error: "Can't remove the last admin." }, baseHeaders);
        }
        const nextUsers = users.filter(function (u) { return u.id !== targetId; });
        try { saveUsers(dataDir, nextUsers); }
        catch (err) { console.error('delete user failed:', err); return sendJson(res, 500, { error: 'Could not update users.csv.' }, baseHeaders); }
        users = nextUsers;
        stores.delete(targetId);
        try { fs.rmSync(userDir(targetId), { recursive: true, force: true }); }
        catch (err) { console.error('could not remove user data dir:', err); return sendJson(res, 500, { error: 'User removed, but their data folder could not be deleted.' }, baseHeaders); }
        return sendJson(res, 200, { ok: true }, baseHeaders);
      }

      /* ----- bootstrap theme script ----- */

      if (pathname === '/api/bootstrap.js') {
        if (method !== 'GET' && method !== 'HEAD') return sendText(res, 405, 'method not allowed\n', null, Object.assign({ Allow: 'GET, HEAD' }, baseHeaders));
        let settings = DEFAULT_SETTINGS;
        const user = authUser(req);
        if (user) {
          try { settings = getStore(user.id).snapshot().settings; } catch (err) { settings = DEFAULT_SETTINGS; }
        }
        const js = '(function(){var r=document.documentElement;r.setAttribute("data-theme",' +
          JSON.stringify(settings.theme) + ');r.setAttribute("data-mode",' + JSON.stringify(settings.mode) + ');})();\n';
        const buf = Buffer.from(js, 'utf8');
        res.writeHead(200, Object.assign({
          'Content-Type': 'application/javascript; charset=utf-8',
          'Content-Length': buf.length,
          'Cache-Control': 'no-store'
        }, baseHeaders));
        return res.end(method === 'HEAD' ? undefined : buf);
      }

      if (pathname.indexOf('/api/') === 0) {
        return sendJson(res, 404, { error: 'Not found.' }, baseHeaders);
      }

      /* ----- static files ----- */

      const entry = STATIC_FILES[pathname];
      if (entry) {
        if (method !== 'GET' && method !== 'HEAD') return sendText(res, 405, 'method not allowed\n', null, Object.assign({ Allow: 'GET, HEAD' }, baseHeaders));
        let data;
        try { data = fs.readFileSync(path.join(publicDir, entry[0])); }
        catch (err) { return sendText(res, 404, 'not found\n', null, baseHeaders); }
        res.writeHead(200, Object.assign({
          'Content-Type': entry[1],
          'Content-Length': data.length,
          'Cache-Control': 'no-cache'
        }, baseHeaders));
        return res.end(method === 'HEAD' ? undefined : data);
      }

      return sendText(res, 404, 'not found\n', null, baseHeaders);
    } catch (err) {
      if (err instanceof HttpError) {
        if (!res.headersSent) sendJson(res, err.status, { error: err.message }, Object.assign({}, err.headers || {}, baseHeaders));
        else res.end();
        return;
      }
      console.error('request failed:', err);
      if (!res.headersSent) sendJson(res, 500, { error: 'Internal server error' }, baseHeaders);
      else res.end();
    }
  });

  server.dataDir = dataDir;
  return server;
}

if (require.main === module) {
  let server;
  try {
    server = createServer({});
  } catch (err) {
    console.error('Failed to open data store:', err.message);
    process.exit(1);
  }
  const port = Number(process.env.PORT || 8080);
  const host = process.env.HOST || '0.0.0.0';
  server.listen(port, host, function () {
    console.log('reckoner / habits listening on http://' + host + ':' + port + ' — data in ' + server.dataDir);
  });
  let closing = false;
  function shutdown() {
    if (closing) return;
    closing = true;
    server.close(function () { process.exit(0); });
    setTimeout(function () { process.exit(0); }, 2000).unref();
  }
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

module.exports = {
  createServer: createServer,
  openStore: openStore,
  filesFor: filesFor,
  normalizeSettings: normalizeSettings,
  revisionOf: revisionOf,
  hashPassword: hashPassword,
  verifyPassword: verifyPassword,
  THEMES: THEMES,
  MODES: MODES
};
