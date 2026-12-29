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
const DEFAULT_SETTINGS = Object.freeze({
  theme: 'reckoner', mode: 'dark', timezone: 'UTC',
  reminderEnabled: false, reminderTime: '09:00', reminderUrl: '', reminderType: 'ntfy'
});
const CORE_FILES = ['habits.csv', 'log.csv', 'todos.csv', 'pauses.csv', 'notes.csv', 'settings.csv'];
const STREAKS_FILE = 'streaks.csv';
const USERS_FILE = 'users.csv';
const USERS_DIR = 'users';
const SNAPSHOT_DIR = 'snapshots';
const DELETED_SNAPSHOT_DIR = 'snapshots';
const SNAPSHOT_FORMAT = 'reckoner-habits-snapshot';
const BACKUP_FORMAT = 'reckoner-habits-backup';
const SNAPSHOT_LIMIT = 20;
const IMPORT_MARKER = '.import_pending';
const REMINDER_LAST_FILE = '.reminder_last';
const SESSION_SECRET_FILE = '.session_secret';
const SESSION_COOKIE = 'rh_session';
const SESSION_TTL_SECONDS = 30 * 24 * 60 * 60;
const MAX_BODY_BYTES = 8_000_000;
const MIN_PASSWORD = 8;
const MAX_PASSWORD = 200;
const REMINDER_TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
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

function isValidTimeZone(value) {
  if (typeof value !== 'string' || !value.trim() || value.length > 64) return false;
  try { new Intl.DateTimeFormat('en-US', { timeZone: value.trim() }); return true; }
  catch (err) { return false; }
}

function isValidReminderUrl(value) {
  if (typeof value !== 'string') return false;
  const url = value.trim();
  if (!url || url.length > 500) return false;
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch (err) { return false; }
}

function normalizeBool(value, fallback) {
  if (typeof value === 'boolean') return value;
  if (value === 'true' || value === '1') return true;
  if (value === 'false' || value === '0') return false;
  return fallback;
}

function normalizeSettingsBase(fallback) {
  const source = fallback && typeof fallback === 'object' ? fallback : {};
  return {
    theme: THEMES.indexOf(source.theme) !== -1 ? source.theme : DEFAULT_SETTINGS.theme,
    mode: MODES.indexOf(source.mode) !== -1 ? source.mode : DEFAULT_SETTINGS.mode,
    timezone: isValidTimeZone(source.timezone) ? source.timezone.trim() : DEFAULT_SETTINGS.timezone,
    reminderEnabled: normalizeBool(source.reminderEnabled, DEFAULT_SETTINGS.reminderEnabled),
    reminderTime: typeof source.reminderTime === 'string' && REMINDER_TIME_RE.test(source.reminderTime) ? source.reminderTime : DEFAULT_SETTINGS.reminderTime,
    reminderUrl: isValidReminderUrl(source.reminderUrl) ? source.reminderUrl.trim() : DEFAULT_SETTINGS.reminderUrl,
    reminderType: (source.reminderType === 'ntfy' || source.reminderType === 'webhook') ? source.reminderType : DEFAULT_SETTINGS.reminderType
  };
}

function normalizeSettings(input, fallback) {
  const fb = normalizeSettingsBase(fallback);
  const source = input && typeof input === 'object' ? input : {};
  return {
    theme: THEMES.indexOf(source.theme) !== -1 ? source.theme : fb.theme,
    mode: MODES.indexOf(source.mode) !== -1 ? source.mode : fb.mode,
    timezone: isValidTimeZone(source.timezone) ? source.timezone.trim() : fb.timezone,
    reminderEnabled: normalizeBool(source.reminderEnabled, fb.reminderEnabled),
    reminderTime: typeof source.reminderTime === 'string' && REMINDER_TIME_RE.test(source.reminderTime) ? source.reminderTime : fb.reminderTime,
    reminderUrl: typeof source.reminderUrl === 'string'
      ? (source.reminderUrl.trim() === '' ? '' : (isValidReminderUrl(source.reminderUrl) ? source.reminderUrl.trim() : fb.reminderUrl))
      : fb.reminderUrl,
    reminderType: (source.reminderType === 'ntfy' || source.reminderType === 'webhook') ? source.reminderType : fb.reminderType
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

function loadState(dataDir, options) {
  const opts = options || {};
  const raw = {};
  const habitRows = readCsvObjects(path.join(dataDir, 'habits.csv'));
  if (habitRows !== null) {
    raw.habits = habitRows.map(function (r) {
      return {
        id: r.id, name: r.name, note: r.note, target: r.target, step: r.step, unit: r.unit, color: r.color,
        startDate: r.start_date, archivedOn: r.archived_on, days: r.days
      };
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

  const pauseRows = readCsvObjects(path.join(dataDir, 'pauses.csv'));
  if (pauseRows !== null) {
    raw.pauses = pauseRows.map(function (r) { return { date: r.date, habitId: r.habit_id }; });
  }

  const noteRows = readCsvObjects(path.join(dataDir, 'notes.csv'));
  if (noteRows !== null) {
    const notes = {};
    noteRows.forEach(function (r) { if (r.date && r.note) notes[r.date] = r.note; });
    raw.notes = notes;
  }

  // raw.habits stays undefined when habits.csv is absent so sanitizeState uses the default five.
  return H.sanitizeState(raw, { defaultStartDate: opts.defaultStartDate });
}

function loadSettings(dataDir) {
  const rows = readCsvObjects(path.join(dataDir, 'settings.csv'));
  const obj = {};
  if (rows) rows.forEach(function (r) { if (r.key) obj[r.key] = r.value; });
  const mapped = {
    theme: obj.theme,
    mode: obj.mode,
    timezone: obj.timezone,
    reminderEnabled: obj.reminder_enabled,
    reminderTime: obj.reminder_time,
    reminderUrl: obj.reminder_url,
    reminderType: obj.reminder_type
  };
  return normalizeSettings(mapped, DEFAULT_SETTINGS);
}

function filesFor(state, settings, asOfKey) {
  const normalizedSettings = normalizeSettings(settings, DEFAULT_SETTINGS);
  const ref = (typeof asOfKey === 'string' && H.parseKey(asOfKey)) ? asOfKey : H.dateKey(new Date());

  const pauses = Array.isArray(state.pauses) ? state.pauses : [];
  const notes = state.notes && typeof state.notes === 'object' ? state.notes : {};

  const habitRows = [['id', 'name', 'note', 'target', 'step', 'unit', 'color', 'start_date', 'archived_on', 'days']];
  state.habits.forEach(function (h) {
    habitRows.push([h.id, h.name, h.note, h.target, h.step, h.unit, h.color, h.startDate || '', h.archivedOn || '', H.habitDays(h)]);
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

  const pauseRows = [['date', 'habit_id']];
  pauses.slice().sort(function (a, b) {
    return a.date === b.date ? a.habitId.localeCompare(b.habitId) : a.date.localeCompare(b.date);
  }).forEach(function (p) { pauseRows.push([p.date, p.habitId]); });

  const noteRows = [['date', 'note']];
  Object.keys(notes).sort().forEach(function (date) { noteRows.push([date, notes[date]]); });

  const settingRows = [
    ['key', 'value'],
    ['theme', normalizedSettings.theme],
    ['mode', normalizedSettings.mode],
    ['timezone', normalizedSettings.timezone],
    ['reminder_enabled', normalizedSettings.reminderEnabled ? 'true' : 'false'],
    ['reminder_time', normalizedSettings.reminderTime],
    ['reminder_url', normalizedSettings.reminderUrl],
    ['reminder_type', normalizedSettings.reminderType]
  ];

  const streakRows = [['as_of', 'scope', 'habit_id', 'name', 'current_streak', 'best_streak', 'total_days_done']];
  H.buildStreakRows(state.habits, state.log, ref, pauses).forEach(function (r) {
    streakRows.push([r.as_of, r.scope, r.habit_id, r.name, r.current_streak, r.best_streak, r.total_days_done]);
  });

  return {
    'habits.csv': csv.stringify(habitRows),
    'log.csv': csv.stringify(logRows),
    'todos.csv': csv.stringify(todoRows),
    'pauses.csv': csv.stringify(pauseRows),
    'notes.csv': csv.stringify(noteRows),
    'settings.csv': csv.stringify(settingRows),
    'streaks.csv': csv.stringify(streakRows)
  };
}

/* Minimal dependency-free ZIP writer (stored entries) for CSV exports. */
let CRC_TABLE = null;
function crc32(buf) {
  if (!CRC_TABLE) {
    CRC_TABLE = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
      CRC_TABLE[n] = c >>> 0;
    }
  }
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) crc = CRC_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function createZip(files, when) {
  const date = when instanceof Date && !isNaN(when.getTime()) ? when : new Date();
  const year = Math.max(1980, date.getFullYear());
  const dosTime = (date.getHours() << 11) | (date.getMinutes() << 5) | Math.floor(date.getSeconds() / 2);
  const dosDate = ((year - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate();
  const locals = [];
  const centrals = [];
  let offset = 0;
  Object.keys(files).forEach(function (name) {
    const data = Buffer.isBuffer(files[name]) ? files[name] : Buffer.from(String(files[name]), 'utf8');
    const nameBuf = Buffer.from(name, 'utf8');
    const crc = crc32(data);
    const size = data.length;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(0, 8);
    local.writeUInt16LE(dosTime, 10);
    local.writeUInt16LE(dosDate, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(size, 18);
    local.writeUInt32LE(size, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    locals.push(local, nameBuf, data);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt16LE(dosTime, 12);
    central.writeUInt16LE(dosDate, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(size, 20);
    central.writeUInt32LE(size, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBuf);
    offset += local.length + nameBuf.length + size;
  });
  const centralBuf = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(0, 4);
  end.writeUInt16LE(0, 6);
  end.writeUInt16LE(Object.keys(files).length, 8);
  end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(centralBuf.length, 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(0, 20);
  return Buffer.concat(locals.concat([centralBuf, end]));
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

function openStore(dataDir, options) {
  const opts = options || {};
  fs.mkdirSync(dataDir, { recursive: true });

  const coreExisted = CORE_FILES.some(function (name) { return fs.existsSync(path.join(dataDir, name)); });
  let state = loadState(dataDir, { defaultStartDate: opts.defaultStartDate });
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
      const normalizedState = H.sanitizeState(nextState, { defaultStartDate: opts.defaultStartDate });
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
      createdAt: Number(r.created_at) || 0,
      sessionVersion: Number(r.session_version) || 0
    });
  });
  return out;
}

function saveUsers(dataDir, users) {
  fs.mkdirSync(dataDir, { recursive: true });
  const rows = [['id', 'username', 'display_name', 'password_hash', 'role', 'created_at', 'session_version']];
  users.forEach(function (u) {
    rows.push([u.id, u.username, u.displayName, u.passwordHash, u.role, u.createdAt, u.sessionVersion || 0]);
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

/* Password changes and "log out other devices" both change this tag, invalidating
   every previously issued session cookie for the account. */
function sessionTag(user) {
  return crypto.createHash('sha256').update(user.passwordHash + ':' + (user.sessionVersion || 0)).digest('hex').slice(0, 16);
}

function signSession(user, secret, nowSeconds) {
  const exp = (nowSeconds || Math.floor(Date.now() / 1000)) + SESSION_TTL_SECONDS;
  const payload = user.id + '.' + exp + '.' + sessionTag(user);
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
  if (!user || sessionTag(user) !== fp) return null;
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

  function accountStartKey(user) {
    const created = user && Number(user.createdAt) > 0 ? new Date(Number(user.createdAt)) : new Date();
    return H.dateKey(H.today(created));
  }

  function getStore(userId) {
    let store = stores.get(userId);
    if (!store) {
      const owner = users.find(function (u) { return u.id === userId; });
      store = openStore(userDir(userId), { defaultStartDate: accountStartKey(owner || {}) });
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
  function prepareUserDirForSetup(user) {
    const id = user.id;
    const dir = userDir(id);
    fs.mkdirSync(dir, { recursive: true });
    const startKey = accountStartKey(user);
    let importPending = true;
    if (legacyRootFilesExist()) {
      let pristine = false;
      try {
        const rootState = loadState(dataDir, { defaultStartDate: startKey });
        const rootSettings = loadSettings(dataDir);
        pristine = stableStringify(rootState) === stableStringify(H.sanitizeState(null, { defaultStartDate: startKey })) &&
          JSON.stringify(rootSettings) === JSON.stringify(DEFAULT_SETTINGS);
      } catch (err) { pristine = false; }
      CORE_FILES.concat([STREAKS_FILE]).forEach(function (name) {
        const src = path.join(dataDir, name);
        if (fs.existsSync(src)) fs.renameSync(src, path.join(dir, name));
      });
      importPending = pristine;
    }
    if (importPending) fs.writeFileSync(markerPath(id), '1', { mode: 0o600 });
    return openStore(dir, { defaultStartDate: startKey });
  }

  function stateSnapshot(user) {
    const snap = getStore(user.id).snapshot();
    snap.legacyImport = hasImportMarker(user.id);
    return snap;
  }

  function makeSessionCookie(user) {
    return sessionCookie(signSession(user, secret), false, cookieSecure);
  }

  /* ---------- per-user snapshots (JSON files inside the user's folder) ---------- */

  function snapshotsDir(userId) { return path.join(userDir(userId), SNAPSHOT_DIR); }
  function snapshotFile(userId, id) { return path.join(snapshotsDir(userId), id + '.json'); }

  function writeJsonAtomic(file, data) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = file + '.tmp-' + process.pid + '-' + crypto.randomBytes(4).toString('hex');
    try {
      fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 });
      fs.renameSync(tmp, file);
    } catch (err) {
      try { fs.rmSync(tmp, { force: true }); } catch (e) { /* ignore */ }
      throw err;
    }
  }

  function listSnapshots(userId) {
    let names = [];
    try { names = fs.readdirSync(snapshotsDir(userId)).filter(function (n) { return /^[A-Za-z0-9._-]+\.json$/.test(n); }); }
    catch (err) { return []; }
    const out = [];
    names.forEach(function (n) {
      try {
        const d = JSON.parse(fs.readFileSync(path.join(snapshotsDir(userId), n), 'utf8'));
        if (d && d.format === SNAPSHOT_FORMAT && typeof d.id === 'string') out.push({ id: d.id, createdAt: d.createdAt || '', reason: d.reason || '' });
      } catch (err) { /* skip corrupt snapshot */ }
    });
    out.sort(function (a, b) { return String(b.createdAt).localeCompare(String(a.createdAt)); });
    return out;
  }

  function readSnapshot(userId, id) {
    if (typeof id !== 'string' || !/^[A-Za-z0-9._-]+$/.test(id)) return null;
    try {
      const d = JSON.parse(fs.readFileSync(snapshotFile(userId, id), 'utf8'));
      if (d && d.format === SNAPSHOT_FORMAT && d.id === id && d.state && typeof d.state === 'object') return d;
    } catch (err) { /* not found */ }
    return null;
  }

  function pruneSnapshots(userId) {
    const list = listSnapshots(userId);
    list.slice(SNAPSHOT_LIMIT).forEach(function (s) {
      try { fs.rmSync(snapshotFile(userId, s.id), { force: true }); } catch (err) { /* ignore */ }
    });
  }

  function makeSnapshot(user, reason) {
    const snap = getStore(user.id).snapshot();
    const now = new Date();
    const id = now.toISOString().replace(/[:.]/g, '-') + '-' + crypto.randomBytes(3).toString('hex');
    const payload = {
      format: SNAPSHOT_FORMAT, version: 1, id: id, createdAt: now.toISOString(),
      reason: typeof reason === 'string' && reason.trim() ? reason.trim().slice(0, 80) : 'manual snapshot',
      state: snap.state, settings: snap.settings
    };
    writeJsonAtomic(snapshotFile(user.id, id), payload);
    pruneSnapshots(user.id);
    return { id: id, createdAt: payload.createdAt, reason: payload.reason };
  }

  function snapshotDeletedUser(target, acting) {
    const dir = path.join(dataDir, DELETED_SNAPSHOT_DIR);
    fs.mkdirSync(dir, { recursive: true });
    const now = new Date();
    const id = 'deleted-' + target.id + '-' + now.toISOString().replace(/[:.]/g, '-');
    const snap = getStore(target.id).snapshot();
    writeJsonAtomic(path.join(dir, id + '.json'), {
      format: 'reckoner-habits-deleted-user-snapshot', version: 1, id: id, createdAt: now.toISOString(),
      deletedBy: acting.username, user: publicUser(target), state: snap.state, settings: snap.settings
    });
    return id;
  }

  /* ---------- reminders (ntfy / JSON webhook) ---------- */

  function localDateTimeInZone(date, timeZone) {
    try {
      const parts = new Intl.DateTimeFormat('en-CA', {
        timeZone: timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
        hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
      }).formatToParts(date);
      const map = {};
      parts.forEach(function (p) { map[p.type] = p.value; });
      return { date: map.year + '-' + map.month + '-' + map.day, time: map.hour + ':' + map.minute };
    } catch (err) {
      const d = H.today(date);
      return { date: H.dateKey(d), time: String(date.getHours()).padStart(2, '0') + ':' + String(date.getMinutes()).padStart(2, '0') };
    }
  }

  async function sendReminder(settings, user, info) {
    const message = info.doneCount + ' of ' + info.requiredCount + ' habits still due today: ' + info.dueNames.join(', ') + '.';
    const text = 'reckoner / habits — ' + (user.displayName || user.username) + ': ' + message;
    const signal = AbortSignal.timeout(5000);
    if (settings.reminderType === 'ntfy') {
      const res = await fetch(settings.reminderUrl, {
        method: 'POST',
        headers: { 'Title': 'reckoner / habits', 'Tags': 'alarm_clock', 'Content-Type': 'text/plain; charset=utf-8' },
        body: text, signal: signal
      });
      if (!res.ok) throw new Error('ntfy HTTP ' + res.status);
    } else {
      const res = await fetch(settings.reminderUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
        body: JSON.stringify({
          title: 'reckoner / habits', text: text, username: user.username, displayName: user.displayName,
          date: info.date, due: info.dueNames, done: info.doneCount, total: info.requiredCount, timestamp: info.now.toISOString()
        }),
        signal: signal
      });
      if (!res.ok) throw new Error('webhook HTTP ' + res.status);
    }
  }

  async function checkReminders(nowDate) {
    const now = nowDate instanceof Date && !isNaN(nowDate.getTime()) ? nowDate : new Date();
    const sent = [];
    for (const user of users.slice()) {
      let snap;
      try { snap = getStore(user.id).snapshot(); } catch (err) { continue; }
      const settings = snap.settings;
      if (!settings.reminderEnabled || !settings.reminderUrl) continue;
      const local = localDateTimeInZone(now, settings.timezone);
      if (local.time !== settings.reminderTime) continue;
      const stamp = local.date + '|' + settings.reminderTime;
      const lastFile = path.join(userDir(user.id), REMINDER_LAST_FILE);
      try { if (fs.readFileSync(lastFile, 'utf8').trim() === stamp) continue; } catch (err) { /* no previous send */ }
      const summary = H.daySummary(snap.state.habits, snap.state.log, local.date, snap.state.pauses);
      if (summary.requiredCount === 0 || summary.complete) continue;
      const dueNames = snap.state.habits.filter(function (h) {
        return summary.requiredIds.indexOf(h.id) !== -1 && summary.doneIds.indexOf(h.id) === -1;
      }).map(function (h) { return h.name; });
      try {
        await sendReminder(settings, user, { date: local.date, now: now, doneCount: summary.doneCount, requiredCount: summary.requiredCount, dueNames: dueNames });
        fs.writeFileSync(lastFile, stamp + '\n', { mode: 0o600 });
        sent.push(user.username);
      } catch (err) {
        console.error('reminder failed for ' + user.username + ':', err.message);
      }
    }
    return sent;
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
        const user = { id: id, username: checked.username, displayName: checked.displayName, passwordHash: hashPassword(checked.password), role: 'admin', createdAt: Date.now(), sessionVersion: 0 };
        let store;
        try { store = prepareUserDirForSetup(user); }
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

      if (pathname === '/api/auth/password') {
        if (method !== 'POST') return sendJson(res, 405, { error: 'Method not allowed' }, Object.assign({ Allow: 'POST' }, baseHeaders));
        const user = requireUser(req);
        let body;
        try { body = await readJsonBody(req); } catch (err) { return sendJson(res, err.status || 400, { error: err.message }, baseHeaders); }
        const currentPassword = body && typeof body.currentPassword === 'string' ? body.currentPassword : '';
        const newPassword = body && typeof body.newPassword === 'string' ? body.newPassword : '';
        if (newPassword.length < MIN_PASSWORD) return sendJson(res, 400, { error: 'New password must be at least ' + MIN_PASSWORD + ' characters.' }, baseHeaders);
        if (newPassword.length > MAX_PASSWORD) return sendJson(res, 400, { error: 'New password must be ' + MAX_PASSWORD + ' characters or fewer.' }, baseHeaders);
        const key = 'pw|' + user.id + '|' + loginKey(req, '');
        const wait = rateLimitRemaining(key);
        if (wait > 0) return sendJson(res, 429, { error: 'Too many attempts. Try again in ' + Math.ceil(wait / 60) + ' minute(s).' }, Object.assign({ 'Retry-After': String(wait) }, baseHeaders));
        if (!verifyPassword(currentPassword, user.passwordHash)) {
          recordLoginFailure(key);
          return sendJson(res, 401, { error: 'Current password is incorrect.' }, baseHeaders);
        }
        loginAttempts.delete(key);
        const oldHash = user.passwordHash;
        const oldVersion = user.sessionVersion || 0;
        user.passwordHash = hashPassword(newPassword);
        user.sessionVersion = oldVersion + 1;
        try { saveUsers(dataDir, users); }
        catch (err) {
          user.passwordHash = oldHash; user.sessionVersion = oldVersion;
          console.error('password change failed:', err);
          return sendJson(res, 500, { error: 'Could not write users.csv.' }, baseHeaders);
        }
        // Every old session is invalid now (password + session version changed); issue a fresh cookie for this device.
        return sendJson(res, 200, { ok: true, user: publicUser(user) }, Object.assign({ 'Set-Cookie': makeSessionCookie(user) }, baseHeaders));
      }

      if (pathname === '/api/auth/logout-all') {
        if (method !== 'POST') return sendJson(res, 405, { error: 'Method not allowed' }, Object.assign({ Allow: 'POST' }, baseHeaders));
        const user = requireUser(req);
        const oldVersion = user.sessionVersion || 0;
        user.sessionVersion = oldVersion + 1;
        try { saveUsers(dataDir, users); }
        catch (err) {
          user.sessionVersion = oldVersion;
          console.error('logout-all failed:', err);
          return sendJson(res, 500, { error: 'Could not write users.csv.' }, baseHeaders);
        }
        // Old cookies are invalid; keep this device signed in with a fresh cookie.
        return sendJson(res, 200, { ok: true, user: publicUser(user) }, Object.assign({ 'Set-Cookie': makeSessionCookie(user) }, baseHeaders));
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

      /* ----- reset, snapshots, export / import (current user) ----- */

      if (pathname === '/api/reset') {
        if (method !== 'POST') return sendJson(res, 405, { error: 'Method not allowed' }, Object.assign({ Allow: 'POST' }, baseHeaders));
        const user = requireUser(req);
        let body;
        try { body = await readJsonBody(req); } catch (err) { return sendJson(res, err.status || 400, { error: err.message }, baseHeaders); }
        const store = getStore(user.id);
        const current = store.snapshot();
        if (!body || typeof body.baseRevision !== 'string' || body.baseRevision !== current.revision) {
          const latest = stateSnapshot(user);
          latest.error = 'Data changed on the server since this page loaded.';
          return sendJson(res, 409, latest, baseHeaders);
        }
        try {
          makeSnapshot(user, 'before reset all data');
          const saved = store.save(H.sanitizeState(null, { defaultStartDate: accountStartKey(user) }), current.settings, body.asOf);
          clearImportMarker(user.id);
          saved.legacyImport = false;
          return sendJson(res, 200, saved, baseHeaders);
        } catch (err) {
          console.error('reset failed:', err);
          return sendJson(res, 500, { error: 'Could not reset the CSV files.' }, baseHeaders);
        }
      }

      if (pathname === '/api/export') {
        if (method !== 'GET') return sendJson(res, 405, { error: 'Method not allowed' }, Object.assign({ Allow: 'GET' }, baseHeaders));
        const user = requireUser(req);
        const snap = getStore(user.id).snapshot();
        const backup = {
          format: BACKUP_FORMAT, version: 1, exportedAt: new Date().toISOString(),
          app: 'reckoner / habits', user: { username: user.username, displayName: user.displayName },
          state: snap.state, settings: snap.settings
        };
        const buf = Buffer.from(JSON.stringify(backup, null, 2) + '\n', 'utf8');
        const filename = 'reckoner-habits-' + user.username + '-' + H.dateKey(new Date()) + '.json';
        res.writeHead(200, Object.assign({
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Length': buf.length,
          'Content-Disposition': 'attachment; filename="' + filename + '"',
          'Cache-Control': 'no-store'
        }, baseHeaders));
        return res.end(buf);
      }

      if (pathname === '/api/export/csv') {
        if (method !== 'GET') return sendJson(res, 405, { error: 'Method not allowed' }, Object.assign({ Allow: 'GET' }, baseHeaders));
        const user = requireUser(req);
        const snap = getStore(user.id).snapshot();
        const generated = filesFor(snap.state, snap.settings, H.dateKey(new Date()));
        const bundle = {};
        ['habits.csv', 'log.csv', 'pauses.csv', 'notes.csv', 'todos.csv'].forEach(function (name) {
          bundle[name] = generated[name];
        });
        const buf = createZip(bundle, new Date());
        const filename = 'reckoner-habits-' + user.username + '-' + H.dateKey(new Date()) + '-csv.zip';
        res.writeHead(200, Object.assign({
          'Content-Type': 'application/zip',
          'Content-Length': buf.length,
          'Content-Disposition': 'attachment; filename="' + filename + '"',
          'Cache-Control': 'no-store'
        }, baseHeaders));
        return res.end(buf);
      }

      if (pathname === '/api/import') {
        if (method !== 'POST') return sendJson(res, 405, { error: 'Method not allowed' }, Object.assign({ Allow: 'POST' }, baseHeaders));
        const user = requireUser(req);
        let body;
        try { body = await readJsonBody(req); } catch (err) { return sendJson(res, err.status || 400, { error: err.message }, baseHeaders); }
        const backup = body && body.backup;
        if (!backup || typeof backup !== 'object' || backup.format !== BACKUP_FORMAT || backup.version !== 1 || !backup.state || typeof backup.state !== 'object' || Array.isArray(backup.state)) {
          return sendJson(res, 400, { error: 'Not a valid reckoner / habits backup file.' }, baseHeaders);
        }
        const store = getStore(user.id);
        const current = store.snapshot();
        if (typeof body.baseRevision !== 'string' || body.baseRevision !== current.revision) {
          const latest = stateSnapshot(user);
          latest.error = 'Data changed on the server since this page loaded.';
          return sendJson(res, 409, latest, baseHeaders);
        }
        try {
          const nextState = H.sanitizeState(backup.state, { defaultStartDate: accountStartKey(user) });
          const nextSettings = normalizeSettings(backup.settings, current.settings);
          makeSnapshot(user, 'before import');
          const saved = store.save(nextState, nextSettings, H.dateKey(new Date()));
          clearImportMarker(user.id);
          saved.legacyImport = false;
          return sendJson(res, 200, saved, baseHeaders);
        } catch (err) {
          console.error('import failed:', err);
          return sendJson(res, 500, { error: 'Could not import the backup.' }, baseHeaders);
        }
      }

      if (pathname === '/api/snapshots') {
        const user = requireUser(req);
        if (method === 'GET') return sendJson(res, 200, { snapshots: listSnapshots(user.id) }, baseHeaders);
        if (method === 'POST') {
          let body = null;
          try { body = await readJsonBody(req); } catch (err) { return sendJson(res, err.status || 400, { error: err.message }, baseHeaders); }
          try {
            const snapshot = makeSnapshot(user, body && body.reason);
            return sendJson(res, 201, { snapshot: snapshot }, baseHeaders);
          } catch (err) {
            console.error('snapshot failed:', err);
            return sendJson(res, 500, { error: 'Could not write snapshot.' }, baseHeaders);
          }
        }
        return sendJson(res, 405, { error: 'Method not allowed' }, Object.assign({ Allow: 'GET, POST' }, baseHeaders));
      }

      const snapshotRestoreMatch = pathname.match(/^\/api\/snapshots\/([A-Za-z0-9._-]+)\/restore$/);
      if (snapshotRestoreMatch) {
        if (method !== 'POST') return sendJson(res, 405, { error: 'Method not allowed' }, Object.assign({ Allow: 'POST' }, baseHeaders));
        const user = requireUser(req);
        const snap = readSnapshot(user.id, snapshotRestoreMatch[1]);
        if (!snap) return sendJson(res, 404, { error: 'Snapshot not found.' }, baseHeaders);
        let body;
        try { body = await readJsonBody(req); } catch (err) { return sendJson(res, err.status || 400, { error: err.message }, baseHeaders); }
        const store = getStore(user.id);
        const current = store.snapshot();
        if (!body || typeof body.baseRevision !== 'string' || body.baseRevision !== current.revision) {
          const latest = stateSnapshot(user);
          latest.error = 'Data changed on the server since this page loaded.';
          return sendJson(res, 409, latest, baseHeaders);
        }
        try {
          makeSnapshot(user, 'before restoring snapshot');
          const saved = store.save(snap.state, normalizeSettings(snap.settings, current.settings), H.dateKey(new Date()));
          clearImportMarker(user.id);
          saved.legacyImport = false;
          return sendJson(res, 200, saved, baseHeaders);
        } catch (err) {
          console.error('snapshot restore failed:', err);
          return sendJson(res, 500, { error: 'Could not restore snapshot.' }, baseHeaders);
        }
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
          const user = { id: id, username: checked.username, displayName: checked.displayName, passwordHash: hashPassword(checked.password), role: checked.role, createdAt: Date.now(), sessionVersion: 0 };
          let store;
          try { store = openStore(userDir(id), { defaultStartDate: accountStartKey(user) }); }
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

      const userPwMatch = pathname.match(/^\/api\/users\/([A-Za-z0-9_-]+)\/password$/);
      if (userPwMatch) {
        const acting = requireAdmin(req);
        if (method !== 'POST') return sendJson(res, 405, { error: 'Method not allowed' }, Object.assign({ Allow: 'POST' }, baseHeaders));
        const target = users.find(function (u) { return u.id === userPwMatch[1]; });
        if (!target) return sendJson(res, 404, { error: 'User not found.' }, baseHeaders);
        if (target.id === acting.id) return sendJson(res, 400, { error: 'Use Account to change your own password.' }, baseHeaders);
        let body;
        try { body = await readJsonBody(req); } catch (err) { return sendJson(res, err.status || 400, { error: err.message }, baseHeaders); }
        const newPassword = body && typeof body.newPassword === 'string' ? body.newPassword : '';
        if (newPassword.length < MIN_PASSWORD) return sendJson(res, 400, { error: 'New password must be at least ' + MIN_PASSWORD + ' characters.' }, baseHeaders);
        if (newPassword.length > MAX_PASSWORD) return sendJson(res, 400, { error: 'New password must be ' + MAX_PASSWORD + ' characters or fewer.' }, baseHeaders);
        const oldHash = target.passwordHash;
        const oldVersion = target.sessionVersion || 0;
        target.passwordHash = hashPassword(newPassword);
        target.sessionVersion = oldVersion + 1;
        try { saveUsers(dataDir, users); }
        catch (err) {
          target.passwordHash = oldHash; target.sessionVersion = oldVersion;
          console.error('password reset failed:', err);
          return sendJson(res, 500, { error: 'Could not write users.csv.' }, baseHeaders);
        }
        return sendJson(res, 200, { ok: true }, baseHeaders);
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
        let deletedSnapshot;
        try { deletedSnapshot = snapshotDeletedUser(target, acting); }
        catch (err) { console.error('delete snapshot failed:', err); return sendJson(res, 500, { error: 'Could not write a safety snapshot; user was not deleted.' }, baseHeaders); }
        const nextUsers = users.filter(function (u) { return u.id !== targetId; });
        try { saveUsers(dataDir, nextUsers); }
        catch (err) { console.error('delete user failed:', err); return sendJson(res, 500, { error: 'Could not update users.csv.' }, baseHeaders); }
        users = nextUsers;
        stores.delete(targetId);
        try { fs.rmSync(userDir(targetId), { recursive: true, force: true }); }
        catch (err) { console.error('could not remove user data dir:', err); return sendJson(res, 500, { error: 'User removed, but their data folder could not be deleted.' }, baseHeaders); }
        return sendJson(res, 200, { ok: true, snapshot: deletedSnapshot }, baseHeaders);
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
  server.checkReminders = checkReminders;
  const reminderIntervalMs = opts.reminderIntervalMs === undefined ? 30000 : Number(opts.reminderIntervalMs);
  if (reminderIntervalMs > 0) {
    const reminderTimer = setInterval(function () {
      checkReminders().catch(function (err) { console.error('reminder tick failed:', err.message); });
    }, reminderIntervalMs);
    reminderTimer.unref();
    server.on('close', function () { clearInterval(reminderTimer); });
  }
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
  createZip: createZip,
  normalizeSettings: normalizeSettings,
  revisionOf: revisionOf,
  hashPassword: hashPassword,
  verifyPassword: verifyPassword,
  THEMES: THEMES,
  MODES: MODES
};
