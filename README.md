# reckoner / habits

A self-hosted, multi-user personal habit, streak, and to-do dashboard. Its visual language
follows the Reckoner desktop in `~/rice`: Gruvbox / Miasma colours, JetBrains Mono, sharp 1px
borders, small numbered kickers, and olive accents.

The app is a dependency-free Node server plus static frontend. **Every user's habits, logs,
pauses, daily notes, to-dos, settings, snapshots and streak snapshot live under `/data`,
backed by the Docker volume `dashboard-data`.** No browser storage is used at runtime, and
there are no native browser dialogs (`window.confirm` / `<dialog>`) — every overlay is
rendered inside the page.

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
   - reset another user's password inline (which signs that user out everywhere);
   - remove other accounts (never themselves; the data folder is deleted too, with an inline
     two-step confirmation, after writing a safety snapshot to `/data/snapshots/`).
3. Regular users see only their own dashboard. Admins can also create other admins.
4. Each user gets their own folder `/data/users/<userId>/` containing their five default
   habits and their own `habits.csv`, `log.csv`, `todos.csv`, `pauses.csv`, `notes.csv`,
   `settings.csv`, `streaks.csv` and `snapshots/` folder.

Security notes:

- Passwords are hashed with scrypt (per-user salt) and stored only as hashes in
  `/data/users.csv` (mode `0600`, hidden from API responses).
- Sessions are `HttpOnly; SameSite=Strict` cookies signed with an HMAC secret persisted in
  `/data/.session_secret` (mode `0600`), valid for 30 days. Logging out clears the cookie.
  Changing a password, logging out other devices or an admin password reset bumps
  `session_version` in `users.csv` so older cookies immediately stop working. Deleted users
  lose access immediately.
- Stale tabs get HTTP `409` instead of silently overwriting newer data. The client shows an
  in-page conflict modal with a safe default (**keep server version**) and an explicit
  **overwrite with mine** option. A clean tab that regains focus refreshes from the server;
  a tab with pending local edits never drops them without that warning.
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

Existing `habits.csv` rows without `start_date` are migrated using the account's creation
date (or earliest log, whichever is earlier), so historical streaks and consistency stay
intact. Missing `pauses.csv`, `notes.csv` and new `settings.csv` keys are created/read with
defaults automatically. Rebuild the container after upgrading (`docker compose up -d --build`);
sessions signed before the upgrade may need a fresh sign-in.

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
  users.csv                     accounts (scrypt hashes + session version; mode 0600)
  .session_secret               HMAC key for session cookies (mode 0600)
  snapshots/                    safety snapshots of deleted users
  users/
    u<hex>/
      habits.csv
      log.csv
      todos.csv
      pauses.csv
      notes.csv
      settings.csv
      streaks.csv
      snapshots/                per-user JSON safety snapshots (last 20 kept)
      .reminder_last            marker preventing duplicate reminder sends
```

| File | Columns | Contents |
|---|---|---|
| `users.csv` | `id,username,display_name,password_hash,role,created_at,session_version` | Accounts. |
| `habits.csv` | `id,name,note,target,step,unit,color,start_date,archived_on,days` | All habits (active and archived). `color` is a theme token (`h1`…`h5`) or `#rrggbb`; `start_date` is the first required day; `archived_on` is the exclusive archive date (empty while active); `days` is a 7-char Mon–Sun mask. |
| `log.csv` | `date,habit_id,value` | Every logged progress value above zero, keyed by local date (`YYYY-MM-DD`) and habit id. |
| `todos.csv` | `id,text,done,created_at` | One-off tasks (`done` is `true`/`false`). |
| `pauses.csv` | `date,habit_id` | Rest/paused days. `habit_id` is a habit id or `*` for all habits. |
| `notes.csv` | `date,note` | Daily note / reflection (max 1,000 characters). |
| `settings.csv` | `key,value` | `theme`, `mode`, `timezone`, `reminder_enabled`, `reminder_time`, `reminder_url`, `reminder_type`. |
| `streaks.csv` | `as_of,scope,habit_id,name,current_streak,best_streak,total_days_done` | Derived snapshot: one `overall` row plus one row per habit, recalculated on every save and startup. |

- Writes are staged to temp files and renamed into place; every save is validated with the
  same rules the UI uses. The server reads CSVs when a user's store is first opened; if you
  edit files by hand, restart the container. Treat `streaks.csv` as read-only output.
- Writes from stale clients are rejected (`409`) and the client shows a conflict modal: keep
  the latest server version (safe default) or explicitly overwrite it with local edits.
- Turning on daily reminders sends one ntfy or JSON webhook POST when habits are still due at
  the chosen local time in the chosen timezone. Reminder URLs are user-supplied; use a topic
  or webhook you control.

## Features

- **Habits that fit you** — start from five defaults, add up to 11 more (16 total), edit
  name/target/step/unit/colour/start date, reorder, archive and restore, or remove any habit.
  New habits take a name, daily target, optional step and unit, a weekday schedule (Mon–Sun
  checkboxes), a start date, and a colour picked from 15 options or the colour picker.
- **Lifecycle-aware streaks** — a habit only counts from its start date until its exclusive
  archive date, on scheduled weekdays, and outside rest days. A day with no required habits is
  *neutral*: it never breaks a streak and is excluded from consistency denominators. Restoring
  an archived habit pauses the archived gap so history stays intact.
- **All-time consistency** — from the earlier of account creation, earliest log or earliest
  habit start through today, inclusive. Only required habit-days count in the denominator;
  per-habit legend shows `done/required`; the chart shows gaps for neutral days and still
  overlays a 7-day rolling average.
- **Calendar day editor & backfill** — click any past or today cell to log/edit its required
  habits, mark rest days for a date range (all habits or one habit) and clear them, and write a
  daily note/reflection. Future days are read-only. The calendar header also has a month/year
  jump picker alongside previous/next/today controls, and cells with notes show a small corner
  marker. Terms: paused/off-day rows still show on Today as muted rows so you can see why they
  aren't required.
- **Account panel** — change password (8–200 characters; signs out other devices), log out
  other devices, save timezone + ntfy/webhook reminder settings (with timezone/browser context
  hints), export a JSON backup or CSV zip archive (habits, log, pauses, notes, to-dos), import
  a backup (with a pre-import snapshot), create manual snapshots and restore snapshots (with a
  pre-restore snapshot). Resetting all data also saves a snapshot first.
- **Admin users** — admins can reset another user's password inline in addition to creating
  and removing accounts; deleted users get a safety snapshot in `/data/snapshots/`.
- **To-dos** — one-off tasks that never affect streaks.
- **Themes** — Reckoner (default), Catppuccin, Gruvbox, Everforest, Nord, and Mono (black &
  white minimal), each with dark and light variants; preferences live in each user's
  `settings.csv`.
- **In-page UI only** — login, setup, habit editor, manage habits, day editor, account panel,
  confirmations, conflict prompt and Users panel are custom overlays with our own backdrop,
  focus trap, Esc/backdrop handling and focus return. No `window.confirm` / `alert` /
  `prompt` and no native `<dialog>`.
- **Stale tabs** — focus/visibility refresh a clean tab from the server; local unsaved edits
  hit `409` and are never dropped without choosing in the conflict modal. The footer shows
  `saving…` / `saved HH:MM` / `save failed — retry`, with failures announced via `role="alert"`.
- **Keyboard shortcuts** — `n` opens a new habit, `t` jumps to today in the calendar,
  `←`/`→` change months when the calendar is focused, and `?` opens the in-page shortcut
  reference (ignored while typing or when a modal is open).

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
a habit from that state starts a fresh list. A new habit starts on the chosen start date (today
by default); days before its start date, weekdays it is not scheduled for, rest days and
days after it is archived are neutral rather than misses. Prefer archives over
deletion when you want to keep historical streaks and insights.

## API

| Route | Auth | Purpose |
|---|---|---|
| `GET /api/auth` | none | `{ user, needsSetup }` for the current cookie. |
| `POST /api/auth/setup` | none, only when no users exist | Create the first admin and sign in. |
| `POST /api/auth/login` | none | Sign in; sets the session cookie (rate-limited). |
| `POST /api/auth/logout` | none | Clears the session cookie. |
| `POST /api/auth/password` | user | Change own password (`{ currentPassword, newPassword }`); bumps session version and issues a fresh cookie. |
| `POST /api/auth/logout-all` | user | Bumps session version so other devices must sign in again; keeps this device signed in. |
| `GET /api/state` | user | Current user's state + settings + revision (+ `legacyImport`). |
| `PUT /api/state` | user | Body `{ state, settings, baseRevision, asOf }`; saves that user's CSVs or returns `409` with the latest copy. |
| `POST /api/reset` | user | Body `{ baseRevision, asOf }`; saves a snapshot then restores the default five habits and clears history/notes/pauses/todos. |
| `GET /api/export` | user | Download a JSON backup (`reckoner-habits-backup`) of state + settings. |
| `GET /api/export/csv` | user | Download a `.zip` of `habits.csv`, `log.csv`, `pauses.csv`, `notes.csv` and `todos.csv`. |
| `POST /api/import` | user | Body `{ backup, baseRevision }`; validates backup, saves a snapshot, replaces state + settings. |
| `GET /api/snapshots` | user | List the user's server-side snapshots. |
| `POST /api/snapshots` | user | Create a manual snapshot (`{ reason }`). |
| `POST /api/snapshots/:id/restore` | user | Body `{ baseRevision }`; saves a safety snapshot then restores that snapshot. |
| `GET /api/users` | admin | Users list with habit counts. |
| `POST /api/users` | admin | Create `{ username, displayName, password, role }`. |
| `POST /api/users/:id/password` | admin | Reset another user's password (`{ newPassword }`) and invalidate their sessions. |
| `DELETE /api/users/:id` | admin | Remove another user and their data folder after writing a deleted-user snapshot to `/data/snapshots/`. |
| `GET /api/bootstrap.js` | optional | Tiny script applying the signed-in user's theme before first paint (default on the auth screen). |
| `GET /healthz` | none | Health endpoint used by Docker. |

## Verify

```bash
node --test tests/
```

- `tests/habits.test.cjs` — date keys, lifecycle/start/archive/restore, weekday schedules,
  pauses, neutral-day streaks, consistency denominators, calendar grid, notes, habit
  editing/reorder/validation, streak snapshot rows, sanitising/migrating state.
- `tests/csv.test.cjs` — quoting, commas, quotes, newlines, BOM/CRLF and header parsing.
- `tests/server.test.cjs` — setup/login/sessions, scrypt hashing, rate limiting, CSRF origin
  checks, password change/logout-all/admin reset, admin user management, per-user CSV
  isolation, lifecycle/pauses/notes CSV persistence, settings validation, reset/export/import/
  CSV-zip/snapshots, deleted-user snapshots, reminder scheduler (ntfy/webhook), restart
  persistence, conflict detection, legacy data adoption, static/CSP headers and the health
  endpoint.
