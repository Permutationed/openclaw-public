# app-janitor

The Mac mini that runs OpenClaw is controlled remotely from a phone
(Telegram + Slack voice). Without supervision it accumulates open apps that
nobody is using — eating memory, cluttering the screen mirrored to the Slack
huddle, and crowding the dock so peekaboo's accessibility queries get
slower. **app-janitor** keeps a small set of essentials alive and quietly
quits everything else once it has been off-screen for a while.

The janitor runs as part of the dashboard process — boots automatically
via `startJanitor()` in [`dashboard/src/server/boot.ts`][boot] after the
flow scheduler — so there is no separate LaunchAgent. State (per-app
`firstSeen` / `lastFrontmost` / quit-backoff history) is persisted
atomically to `~/.openclaw/app-janitor-state.json`.

## What it does, on each tick

1. **Keep essentials alive.** Default essentials: `Slack`, `Codex`,
   `Terminal`. If any of them are not running, the janitor relaunches via
   `peekaboo run`. Essentials are matched by name (operator-friendly) or
   bundle id.
2. **Quit non-essentials idle for ≥ 30 min.** Frontmost time is tracked
   from peekaboo's `apps list`. The "idle" window is the time since the
   app was last frontmost (or first seen, if never). Quits go through
   `osascript` keyed on bundle id (always ASCII, injection-impossible).
   A protected list (Finder, dock, system services, OpenClaw's own
   processes) is excluded by default.
3. **Verify and back off.** After issuing the quit, the janitor re-lists
   the apps to confirm the quit landed. If it didn't (modal save dialog,
   `osascript` rejected, etc.), the app is put on exponential backoff so
   we don't retry-storm an app holding an unsaved-document prompt.
4. **Persist.** State is written tmp-then-rename so a crash mid-write
   never produces a half-file.

## Defaults (overridable per call)

| Field | Default | Source |
|---|---|---|
| `essential` | `["Slack", "Codex", "Terminal"]` | [`app-janitor.ts:11`][lib] |
| `protected` | Finder, peekaboo, dashboard, gbrain, etc. | [`app-janitor.ts:13`][lib] |
| `idleThresholdMs` | 30 min | [`app-janitor.ts:29`][lib] |
| `tickIntervalMs` | 5 min | [`app-janitor.ts:30`][lib] |

A single call can override `essential` or `idleMinutes`; values are clamped
at the lib boundary so a bad arg can't lower the idle threshold below
1 min or push the tick interval to zero.

## Surfaces

The janitor is callable three ways:

- **Auto-tick** every `tickIntervalMs` from the dashboard process.
- **HTTP** — `POST /api/actions/app-janitor` with body
  `{action: "tick" | "start" | "stop" | "status", essential?, idleMinutes?}`.
  The route is gated by `requireRouteAuth`. See
  [`dashboard/src/app/api/actions/app-janitor/route.ts`][route].
- **Chat / Telegram tool** — `app_janitor` is registered in the chat tool
  list with a dispatcher case. The brain calls
  `app_janitor({action: "tick"})` etc. on operator request.

## Source

- Library: [`dashboard/src/lib/app-janitor.ts`][lib]
- HTTP route: [`dashboard/src/app/api/actions/app-janitor/route.ts`][route]
- Boot wiring: [`dashboard/src/server/boot.ts`][boot] — `startJanitor()` call
- Chat tool registration: [`dashboard/src/app/api/chat/route.ts`][chat] — search for `app_janitor`

[lib]: ../../../dashboard/src/lib/app-janitor.ts
[route]: ../../../dashboard/src/app/api/actions/app-janitor/route.ts
[boot]: ../../../dashboard/src/server/boot.ts
[chat]: ../../../dashboard/src/app/api/chat/route.ts

## See also

- [testing.md](./testing.md) — concrete commands + manual verification
- [workflows.md](./workflows.md) — operator-facing flows end-to-end
