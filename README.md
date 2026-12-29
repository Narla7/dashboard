# reckoner / habits

A self-hosted, multi-user personal habit, streak, and to-do dashboard. Its visual language
follows the Reckoner desktop in `~/rice`: Gruvbox / Miasma colours, JetBrains Mono, sharp 1px
borders, small numbered kickers, and olive accents.

The app is a dependency-free Node server plus static frontend. **Every user's habits, logs,
to-dos, settings and streak snapshot live in CSV files under `/data`, backed by the Docker
volume `dashboard-data`.** No browser storage is used at runtime, and there are no native
browser dialogs (`window.confirm` / `<dialog>`) — every overlay is rendered inside the page.

## Run with Docker

```bash
docker compose up -d --build
# open http://localhost:67
```

- Host port `67` maps to the Node server on container port `8080`.
- Named volume **`dashboard-data`** is mounted at **`/data`** and survives container
  stop/restart/recreate, rebuilds, and `docker compose down` / `up`.
- **`docker compose down -v`** (or `docker volume rm dashboard-data`) deletes the volume and
  all data permanently. Back it up if it matters.
- The container runs as the unprivileged `node` user; `/data` is owned by that user.
- Put it behind HTTPS if exposed beyond your LAN, and set `COOKIE_SECURE=1` so session cookies
  get the `Secure` flag.

Inspect the data:

```bash
docker compose exec dashboard ls -l /data /data/users
docker compose exec dashboard cat /data/users.csv
docker compose exec dashboard sh -c 'ls -l /data/users/*/'
docker compose exec dashboard sh -c 'cat /data/users/*/habits.csv'
```

Back up / restore the volume:

```bash
# backup to ./dashboard-data-backup.tgz
docker run --rm -v dashboard-data:/data -v "$PWD":/backup alpine \
  tar czf /backup/dashboard-data-backup.tgz -C /data .

# restore
docker run --rm -v dashboard-data:/data -v "$PWD":/backup alpine \
  sh -c 'tar xzf /backup/dashboard-data-backup.tgz -C /data'
```

Plain Docker without Compose:

```bash
docker build -t reckoner-habits .
docker run -d --name dashboard -p 67:8080 -v dashboard-data:/data \
  --restart unless-stopped reckoner-habits
```

To use a host directory instead, bind-mount it at `/data` (writable by UID 1000, the `node`
user inside the image): `-v /srv/habits-data:/data`.

## First run, users and roles

1. On a fresh `/data`, open the dashboard and **create the admin account** (username, optional
   display name, password of 8+ characters).
2. Admins see a **users** link next to **log out** in the dashboard header area. It opens the
   in-page Users panel where admins can:
   - create accounts (username, display name, password, role `user` or `admin`);
   - see existing users and their habit count;
   - remove other accounts (never themselves; the data folder is deleted too, with an inline
     two-step confirmation).
3. Regular users see only their own dashboard. Admins can also create other admins.
4. Each user gets their own folder `/data/users/<userId>/` containing their five default
   habits and their own `habits.csv`, `log.csv`, `todos.csv`, `settings.csv`, `streaks.csv`.

Security notes:

- Passwords are hashed with scrypt (per-user salt) and stored only as hashes in
  `/data/users.csv` (mode `0600`, hidden from API responses).
- Sessions are `HttpOnly; SameSite=Strict` cookies signed with an HMAC secret persisted in
  `/data/.session_secret` (mode `0600`), valid for 30 days. Logging out clears the cookie.
  Stale tabs get HTTP `409` instead of overwriting newer data; deleted users lose access
  immediately.
- Login failures are rate-limited (8 failed attempts per username/IP per 10 minutes, then a
  5-minute block). Mutating API calls reject mismatched `Origin` headers.
- There is no open sign-up: accounts are created by an admin after setup.

### Upgrading from earlier versions

- **Single-user CSV data** at the `/data` root (`habits.csv`, `log.csv`, `todos.csv`,
  `settings.csv`, `streaks.csv`) is moved into the first admin's folder during setup.
- **Old browser `localStorage` data** (`reckoner.habits.v1`, `reckoner.theme`,
  `reckoner.mode`) is imported once into the first admin's CSV files only when the store is
  brand new, or when it contained only untouched default root CSVs. The browser keys are
  removed after the CSV save succeeds. After that, the app never reads or writes browser
  storage.

Password change / reset and profile editing are not implemented yet.

## Local development

Requires Node 22+; there are no dependencies and no build step.

```bash
node server.js                      # http://localhost:8080, data in ./data
PORT=8000 DATA_DIR=/tmp/habits node server.js
node --test tests/                  # unit + server/CSV/auth integration tests
```

`./data` and `dev-data/` are git-ignored.

## Data layout (CSV)

```text
/data/
  users.csv                     accounts (scrypt password hashes; mode 0600)
  .session_secret               HMAC key for session cookies (mode 0600)
  users/
    u<hex>/
      habits.csv
      log.csv
      todos.csv
      settings.csv
      streaks.csv
```

| File | Columns | Contents |
|---|---|---|
| `users.csv` | `id,username,display_name,password_hash,role,created_at` | Accounts. |
| `habits.csv` | `id,name,note,target,step,unit,color` | Active habits. `color` is a theme token (`h1`…`h5`) for the default five or `#rrggbb` for custom colours. |
| `log.csv` | `date,habit_id,value` | Every logged progress value above zero, keyed by local date (`YYYY-MM-DD`) and habit id. |
| `todos.csv` | `id,text,done,created_at` | One-off tasks (`done` is `true`/`false`). |
| `settings.csv` | `key,value` | `theme` and `mode` (`dark`/`light`). |
| `streaks.csv` | `as_of,scope,habit_id,name,current_streak,best_streak,total_days_done` | Derived snapshot: one `overall` row plus one row per habit, recalculated on every save and startup. |

- Writes are staged to temp files and renamed into place; every save is validated with the
  same rules the UI uses. The server reads CSVs when a user's store is first opened; if you
  edit files by hand, restart the container. Treat `streaks.csv` as read-only output.
- Writes from stale clients are rejected (`409`) and the client reloads the latest server copy.

## Features

- **Habits that fit you** — start from five defaults, add up to 11 more (16 total), and
  remove any you don't want. New habits take a name, daily target, optional step and unit,
  and a colour picked from 10 presets or the native colour picker.
- **Streaks** — a streak day is a day where every active habit hits target. Per-habit streaks
  appear on each row, and the live current/best streak snapshot is written to `streaks.csv`.
  Today doesn't break a streak until the day is over.
- **All-time consistency** — instead of fixed 14/30/90-day ranges, the consistency stat, donut,
  per-habit legend and daily completion chart cover every calendar day the service has been in
  use: from the earlier of account creation and the earliest logged day through today,
  inclusive. Missed days count in the denominator (owning the account counts, even with zero
  check-ins); the chart still overlays a 7-day rolling average.
- **To-dos** — one-off tasks that never affect streaks.
- **Themes** — Reckoner (default), Catppuccin, Gruvbox, Everforest, Nord, and Mono (black &
  white minimal), each with dark and light variants; preferences live in each user's
  `settings.csv`.
- **In-page UI only** — login, setup, add habit, confirmations and the Users panel are custom
  overlays with our own backdrop, focus trap, Esc/backdrop handling and focus return. No
  `window.confirm` / `alert` / `prompt` and no native `<dialog>`.

Default five:

| Habit | Target | How to log |
|---|---|---|
| Reading | daily check | tick the box |
| Journalling | daily check | tick the box |
| Skipping | 1,000 skips (jump rope) | tick, or `−` / `+` in steps of 100 |
| Assignments | 120 minutes (2 hrs) | tick, or `−` / `+` in steps of 30 |
| Studying | 120 minutes (2 hrs) | tick, or `−` / `+` in steps of 30 |

Ticking a numeric habit marks it complete; ticking it again resets it to zero. The `×` on a
habit removes it after in-page confirmation, including its logged history — historical
"perfect days" are recalculated from the remaining habits. **Every habit can be removed,
including the last one:** with zero habits the dashboard shows an empty state with an
Add a habit button and zero stats. `habits.csv` and `log.csv` stay header-only, `streaks.csv`
keeps only its overall row, and the default five do not come back on reload or restart. Adding
a habit from that state starts a fresh list. Adding a habit also applies to history: earlier
days without it no longer count as perfect or as part of a streak.

## API

| Route | Auth | Purpose |
|---|---|---|
| `GET /api/auth` | none | `{ user, needsSetup }` for the current cookie. |
| `POST /api/auth/setup` | none, only when no users exist | Create the first admin and sign in. |
| `POST /api/auth/login` | none | Sign in; sets the session cookie (rate-limited). |
| `POST /api/auth/logout` | none | Clears the session cookie. |
| `GET /api/state` | user | Current user's state + settings + revision (+ `legacyImport`). |
| `PUT /api/state` | user | Body `{ state, settings, baseRevision, asOf }`; saves that user's CSVs or returns `409` with the latest copy. |
| `GET /api/users` | admin | Users list with habit counts. |
| `POST /api/users` | admin | Create `{ username, displayName, password, role }`. |
| `DELETE /api/users/:id` | admin | Remove another user and their data folder. |
| `GET /api/bootstrap.js` | optional | Tiny script applying the signed-in user's theme before first paint (default on the auth screen). |
| `GET /healthz` | none | Health endpoint used by Docker. |

## Verify

```bash
node --test tests/
```

- `tests/habits.test.cjs` — date keys, streak rules, custom habit validation, removal,
  stats, calendar grid, streak snapshot rows, sanitising/migrating state.
- `tests/csv.test.cjs` — quoting, commas, quotes, newlines, BOM/CRLF and header parsing.
- `tests/server.test.cjs` — setup/login/sessions, scrypt hashing, rate limiting, CSRF origin
  checks, admin user management, per-user CSV isolation, restart persistence, conflict
  detection, legacy data adoption, static/CSP headers and the health endpoint.
