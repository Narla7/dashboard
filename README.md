# reckoner / habits

A local-first personal habit, streak, and to-do dashboard. Its visual language follows the
Reckoner desktop in `~/rice`: Gruvbox / Miasma colours, JetBrains Mono, sharp 1px borders,
small numbered kickers, and olive accents.

## Run

```bash
cd ~/dashboard
python3 -m http.server 8000
# open http://localhost:8000
```

No build step or dependencies. Opening `index.html` directly mostly works too, but serving the
folder avoids `file://` storage quirks in some browsers.

## Habits

| Habit | Target | How to log |
|---|---|---|
| Reading | daily check | tick the box |
| Journalling | daily check | tick the box |
| Skipping | 1,000 skips (jump rope) | tick, or `−` / `+` in steps of 100 |
| Assignments | 120 minutes (2 hrs) | tick, or `−` / `+` in steps of 30 |
| Studying | 120 minutes (2 hrs) | tick, or `−` / `+` in steps of 30 |

Ticking a numeric habit marks it complete; ticking it again resets it to zero. If "skipping"
means something other than jump-rope skips, edit its entry in `habits.js`.

## Rules

- A **streak day** is a day where all five habits hit target. The current streak counts back
  from today if today is complete, otherwise from yesterday — today only breaks the streak
  once it is over. Per-habit streaks follow the same rule.
- Partial progress counts toward that habit's bar, not completion.
- Days roll over at local midnight (the dashboard re-renders if left open).
- The to-do list is for one-off tasks and never affects streaks.

## Data

Everything is stored in `localStorage` under `reckoner.habits.v1`; nothing leaves the browser.
There are no accounts or sync. Browser storage is tied to the address and port, so keep opening
the dashboard from the same URL. "reset all data" in the footer clears habits, history, and
to-dos after a confirmation.

## Verify

```bash
node --test tests/
```

`tests/habits.test.cjs` covers date keys, streak rules, clamping, range stats, the calendar
grid, and sanitising stored data.
