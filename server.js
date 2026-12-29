/* reckoner / habits — tiny dependency-free Node server.
   Serves the static dashboard and persists everything as CSV files in DATA_DIR (default /data in Docker). */
'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const H = require('./habits.js');
const csv = require('./csv.js');

const THEMES = ['reckoner', 'catppuccin', 'gruvbox', 'everforest', 'nord', 'mono'];
const MODES = ['dark', 'light'];
const DEFAULT_SETTINGS = Object.freeze({ theme: 'reckoner', mode: 'dark' });
const CORE_FILES = ['habits.csv', 'log.csv', 'todos.csv', 'settings.csv'];
const STREAKS_FILE = 'streaks.csv';
const MAX_BODY_BYTES = 1_000_000;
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

function normalizeSettings(input, fallback) {
  const fb = normalizeSettingsBase(fallback);
  const source = input && typeof input === 'object' ? input : {};
  return {
    theme: typeof source.theme === 'string' && THEMES.indexOf(source.theme) !== -1 ? source.theme : fb.theme,
    mode: typeof source.mode === 'string' && MODES.indexOf(source.mode) !== -1 ? source.mode : fb.mode
  };
}

function normalizeSettingsBase(fallback) {
  const source = fallback && typeof fallback === 'object' ? fallback : {};
  return {
    theme: typeof source.theme === 'string' && THEMES.indexOf(source.theme) !== -1 ? source.theme : DEFAULT_SETTINGS.theme,
    mode: typeof source.mode === 'string' && MODES.indexOf(source.mode) !== -1 ? source.mode : DEFAULT_SETTINGS.mode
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
      return snapshot(false);
    }
  };
}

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
      if (tooLarge) return reject(Object.assign(new Error('Request body too large'), { status: 413 }));
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8') || 'null');
        resolve(parsed);
      } catch (err) {
        reject(Object.assign(new Error('Invalid JSON body'), { status: 400 }));
      }
    });
    req.on('error', reject);
  });
}

function createServer(options) {
  const opts = options || {};
  const dataDir = path.resolve(opts.dataDir || process.env.DATA_DIR || path.join(__dirname, 'data'));
  const publicDir = path.resolve(opts.publicDir || __dirname);
  const store = openStore(dataDir);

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

      if (pathname === '/healthz') {
        if (method !== 'GET' && method !== 'HEAD') return sendText(res, 405, 'method not allowed\n', null, Object.assign({ Allow: 'GET, HEAD' }, baseHeaders));
        const body = 'ok\n';
        res.writeHead(200, Object.assign({ 'Content-Type': 'text/plain; charset=utf-8', 'Content-Length': Buffer.byteLength(body), 'Cache-Control': 'no-store' }, baseHeaders));
        return res.end(method === 'HEAD' ? undefined : body);
      }

      if (pathname === '/api/state') {
        if (method === 'GET') return sendJson(res, 200, store.snapshot(true), baseHeaders);
        if (method === 'PUT') {
          let body;
          try { body = await readJsonBody(req); }
          catch (err) { return sendJson(res, err.status || 400, { error: err.message }, baseHeaders); }
          if (!body || typeof body !== 'object' || !body.state || typeof body.state !== 'object' || Array.isArray(body.state)) {
            return sendJson(res, 400, { error: 'Expected { state, settings, baseRevision, asOf }' }, baseHeaders);
          }
          const current = store.snapshot(false);
          if (typeof body.baseRevision !== 'string' || body.baseRevision !== current.revision) {
            return sendJson(res, 409, Object.assign({ error: 'Data changed on the server since this page loaded.' }, current), baseHeaders);
          }
          const nextSettings = normalizeSettings(body.settings, current.settings);
          let saved;
          try { saved = store.save(body.state, nextSettings, body.asOf); }
          catch (err) {
            console.error('save failed:', err);
            return sendJson(res, 500, { error: 'Could not write CSV files' }, baseHeaders);
          }
          return sendJson(res, 200, saved, baseHeaders);
        }
        return sendJson(res, 405, { error: 'Method not allowed' }, Object.assign({ Allow: 'GET, PUT' }, baseHeaders));
      }

      if (pathname === '/api/bootstrap.js') {
        if (method !== 'GET' && method !== 'HEAD') return sendText(res, 405, 'method not allowed\n', null, Object.assign({ Allow: 'GET, HEAD' }, baseHeaders));
        const settings = store.snapshot(false).settings;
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
      console.error('request failed:', err);
      if (!res.headersSent) sendJson(res, 500, { error: 'Internal server error' }, baseHeaders);
      else res.end();
    }
  });

  server.store = store;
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
  THEMES: THEMES,
  MODES: MODES
};
