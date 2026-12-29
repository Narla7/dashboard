# reckoner / habits

A local-first personal habit, streak, and to-do dashboard. Its visual language follows the
Reckoner desktop in `~/rice`: Gruvbox / Miasma colours, JetBrains Mono, sharp 1px borders,
small numbered kickers, and olive accents. No build step and no dependencies.

## Features

- **Habits that fit you** — start from five defaults, add up to 11 more (16 total), and remove
  any you don't want. New habits take a name, daily target, optional step and unit, and a
  colour picked from the palette or the native colour picker.
- **Streaks** — a streak day is a day where every active habit hits target. Per-habit streaks
  are shown on each row. Today doesn't break a streak until the day is over.
- **To-dos** — one-off tasks that never affect streaks.
- **Themes** — Reckoner (default), Catppuccin, Gruvbox, Everforest, Nord, and Mono (black &
  white minimal), each with dark and light variants. The default is Reckoner dark.
- **Local data** — everything lives in `localStorage`; the container only serves static files.

## Run locally

```bash
python3 -m http.server 8000
# open http://localhost:8000
```

## Run with Docker

```bash
docker build -t reckoner-habits .
docker run -d --name dashboard -p 67:80 --restart unless-stopped reckoner-habits
# open http://localhost:67
```

Or with Compose:

```bash
docker compose up -d --build
```

The image is nginx serving the static files with gzip, a Content-Security-Policy, security
headers, and a `/healthz` endpoint used by `HEALTHCHECK`.

**There is no Docker volume — the container is stateless.** Habits, history, to-dos, and theme
preferences live in the browser's `localStorage`, which is scoped to the scheme + host + port.
Stopping, restarting, recreating, or rebuilding the container does **not** erase them, because
the data never lived in the container. It is lost only if you clear that site's browser data,
use a private window or a different browser/device, or open a different address/port. Keep
using the same URL (for example `http://localhost:67`) and back up browser data if it matters.
Sharing data across devices would require adding a backend and a real persisted volume.

## Habits

Default five:

| Habit | Target | How to log |
|---|---|---|
| Reading | daily check | tick the box |
| Journalling | daily check | tick the box |
| Skipping | 1,000 skips (jump rope) | tick, or `−` / `+` in steps of 100 |
| Assignments | 120 minutes (2 hrs) | tick, or `−` / `+` in steps of 30 |
| Studying | 120 minutes (2 hrs) | tick, or `−` / `+` in steps of 30 |

Click **Add habit** to create your own:

- **Daily target** — any whole number from 1 to 100,000. Target `1` becomes a simple daily
  check; anything higher gets a progress bar and `−` / `+` stepper.
- **Step** — how much one `+` click adds (defaults to 1; forced to 1 when the target is 1).
- **Unit** — optional label such as `pages`, `glasses`, or `min`.
- **Colour** — ten presets plus a custom colour picker. Custom habits keep their exact colour
  across themes; the five defaults use per-theme palette slots so they adapt to each theme.

Ticking a numeric habit marks it complete; ticking it again resets it to zero. The `×` on a
habit removes it after a confirmation, including its logged history — historical "perfect
days" are recalculated from the remaining habits. The last remaining habit can't be removed.
Adding a habit also applies to history: earlier days without it no longer count as perfect or
as part of a streak.

If "skipping" means something other than jump-rope skips, edit its entry in `habits.js`.

## Themes and dark / light

Pick a theme and mode in the top-right controls. Preferences are saved separately from habit
data, so **reset all data** restores the default five habits and clears history/to-dos without
changing your theme. `theme-init.js` applies the saved theme before first paint to avoid a
light-mode flash.

| Theme | Dark | Light |
|---|---|---|
| Reckoner (default) | warm Gruvbox / Miasma dark | warm parchment |
| Catppuccin | Mocha | Latte |
| Gruvbox | classic dark | classic light |
| Everforest | dark medium | light medium |
| Nord | Polar Night | Snow Storm |
| Mono | black & white minimal | black & white minimal |

## Data

- `reckoner.habits.v1` — `{ habits, log, todos }`. First-release `{ log, todos }` data migrates
  automatically onto the default five.
- `reckoner.theme`, `reckoner.mode` — theme family and dark/light preference.
- **reset all data** in the footer asks for confirmation, restores the default five, and clears
  history and to-dos.

## Verify

```bash
node --test tests/
```

`tests/habits.test.cjs` covers date keys, streak rules, custom habit validation, removing
habits and their history, per-habit totals, the calendar grid, and sanitising/migrating stored
data.
