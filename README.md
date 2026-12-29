# reckoner / habits

A self-hosted personal habit, streak, and to-do dashboard. Its visual language follows the
Reckoner desktop in `~/rice`: Gruvbox / Miasma colours, JetBrains Mono, sharp 1px borders,
small numbered kickers, and olive accents.

The app is a tiny dependency-free Node server plus static frontend. **All data lives in CSV
files under `/data` inside the container, backed by the Docker volume `dashboard-data`.**

## Run with Docker

```bash
docker compose up -d --build
# open http://localhost:67
```

- Host port `67` maps to the Node server on container port `8080`.
- Named volume **`dashboard-data`** is mounted at **`/data`**. It survives container
  stop/restart/recreate and `docker compose down` / `up` / rebuilds.
- **`docker compose down -v`** (or `docker volume rm dashboard-data`) deletes the volume and
  all data permanently. Back it up if it matters.
- The container runs as the unprivileged `node` user; `/data` is owned by that user.

Inspect the CSVs:

```bash
docker compose exec dashboard ls -l /data
docker compose exec dashboard cat /data/habits.csv
docker compose exec dashboard cat /data/streaks.csv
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

To use a host directory instead, bind-mount it at `/data` (it must be writable by UID 1000,
the `node` user inside the image): `-v /srv/habits-data:/data`.

## Local development

Requires Node 22+; there are no dependencies and no build step.

```bash
node server.js                      # http://localhost:8080, data in ./data
PORT=8000 DATA_DIR=/tmp/habits node server.js
node --test tests/                  # unit + server/CSV integration tests
```

`./data` and `dev-data/` are git-ignored.

## Data files (CSV)

All files are UTF-8 CSV with a header row, created automatically on first start.

| File in `/data` | Columns | Contents |
|---|---|---|
| `habits.csv` | `id,name,note,target,step,unit,color` | Active habits. `color` is a theme token (`h1`…`h5`) for the default five or `#rrggbb` for custom colours. |
| `log.csv` | `date,habit_id,value` | Every logged progress value above zero, keyed by local date (`YYYY-MM-DD`) and habit id. |
| `todos.csv` | `id,text,done,created_at` | One-off tasks (`done` is `true`/`false`). |
| `settings.csv` | `key,value` | `theme` and `mode` (`dark`/`light`). |
| `streaks.csv` | `as_of,scope,habit_id,name,current_streak,best_streak,total_days_done` | Derived snapshot: one `overall` row plus one row per habit, recalculated on every save and startup. |

- Writes are staged to temp files and renamed into place; every save is validated with the
  same rules the UI uses, and the server rejects stale writes (HTTP 409) so a second tab
  cannot silently overwrite newer data.
- The server reads the CSVs at startup. If you edit files by hand, stop the container, edit,
  then start it again. Treat `streaks.csv` as read-only output.
- **No browser storage is used.** Browser `localStorage` is untouched except for a one-time
  migration: if `/data` is brand new and old keys (`reckoner.habits.v1`, `reckoner.theme`,
  `reckoner.mode`) exist in the browser, they are imported into the CSV files on first load
  and the old keys are removed once the CSV save succeeds.

## Features

- **Habits that fit you** — start from five defaults, add up to 11 more (16 total), and
  remove any you don't want. New habits take a name, daily target, optional step and unit,
  and a colour picked from 10 presets or the native colour picker.
- **Streaks** — a streak day is a day where every active habit hits target. Per-habit streaks
  appear on each row, and the live current/best streak snapshot is written to `streaks.csv`.
  Today doesn't break a streak until the day is over.
- **To-dos** — one-off tasks that never affect streaks.
- **Themes** — Reckoner (default), Catppuccin, Gruvbox, Everforest, Nord, and Mono (black &
  white minimal), each with dark and light variants. Choices are stored in `settings.csv`.

Default five:

| Habit | Target | How to log |
|---|---|---|
| Reading | daily check | tick the box |
| Journalling | daily check | tick the box |
| Skipping | 1,000 skips (jump rope) | tick, or `−` / `+` in steps of 100 |
| Assignments | 120 minutes (2 hrs) | tick, or `−` / `+` in steps of 30 |
| Studying | 120 minutes (2 hrs) | tick, or `−` / `+` in steps of 30 |

Click **Add habit** to create your own: target `1` becomes a daily check, higher targets get a
progress bar and stepper (`Step` is how much one `+` adds; forced to 1 when target is 1).
`Unit` is an optional label like `pages`, `glasses`, or `min`.

Ticking a numeric habit marks it complete; ticking it again resets it to zero. The `×` on a
habit removes it after an in-page confirmation, including its logged history — historical
"perfect days" are recalculated from the remaining habits. The last remaining habit can't be
removed. Adding a habit also applies to history: earlier days without it no longer count as
perfect or as part of a streak. If "skipping" means something other than jump-rope skips,
edit its row in `habits.csv` (while stopped) or its entry in `habits.js`.

## API

| Route | Purpose |
|---|---|
| `GET /api/state` | Full state + settings + revision (+ `fresh` on a brand-new store). |
| `PUT /api/state` | Body `{ state, settings, baseRevision, asOf }`; saves CSV files or returns `409` with the latest copy. |
| `GET /api/bootstrap.js` | Tiny generated script applying the saved theme/mode before first paint. |
| `GET /healthz` | Health endpoint used by Docker. |

## Verify

```bash
node --test tests/
```

- `tests/habits.test.cjs` — date keys, streak rules, custom habit validation, removal,
  stats, calendar grid, streak snapshot rows, sanitising/migrating state.
- `tests/csv.test.cjs` — quoting, commas, quotes, newlines, BOM/CRLF and header parsing.
- `tests/server.test.cjs` — CSV persistence and reload across restarts, conflict detection,
  payload validation, static/CSP headers, bootstrap theme script, health endpoint.
