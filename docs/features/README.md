# OpenClaw feature docs

Per-feature documentation for the work consolidated onto
`<owner>/consolidate-features` from the four feature branches that
landed during the 2026-04-30 consolidation pass.

## Conventions

Each feature gets its own directory with three (or four) files:

| File | Purpose |
|---|---|
| `README.md` | What the feature is, why it exists, links to source. **Read this first.** |
| `testing.md` | Concrete commands and manual steps to verify behaviour. |
| `workflows.md` | User-facing flows end-to-end. The "what does the operator see / type / receive" guide. |
| `bug-fix-waves.md` | _(x-outbound only)_ The six bug-fix waves layered on top of the feature; per-wave verification + still-open follow-ups. |

## Index

| Feature | Branch | Summary |
|---|---|---|
| [app-janitor](./app-janitor/README.md) | `<owner>/app-janitor` | Keep essential apps alive on the Mac mini, close non-essentials idle for ≥ 30 min. Auto-starts at dashboard boot. Callable from chat/Telegram. |
| [investigate-features](./investigate-features/README.md) | `<owner>/investigate-features` | Free-text Telegram intake (any non-slash message goes through the dashboard chat brain), Conductor / git_op tool wiring, SSE parser, `chat_sessions` SQLite table, vitest harness (now 70+ tests for `approval-bridge`). |
| [li-outbound](./li-outbound/README.md) | `<owner>/li-outbound` | LinkedIn outbound automation: CSV-driven Playwright connect-bot, throttled drip runner with cross-process sender lock, cooldown machine, Telegram alerts, CLI runner. Plus a 5-stream codebase audit + 58 fixes. |
| [x-outbound](./x-outbound/README.md) | `<owner>/x-outbound` | X (Twitter) outbound automation: voice corpus + rules + dynamic few-shot, Postiz REST client, manual reply pipeline, mode gates (`draft_only` / `approval` / `auto_post`), Telegram `/x-*` commands. Plus a 168-finding bug audit and ~93 fixes across 6 waves. |

## How features interact

These four features are largely independent surfaces but share three common
substrates landed during consolidation:

- **`approval-bridge` daemon** — already on `consolidate-features` from
  earlier work; both `investigate-features` (free-text intake) and
  `x-outbound` (`/x-*` commands) extended its Telegram dispatcher;
  `li-outbound` reuses it for LinkedIn cooldown notifications.
- **`requireRouteAuth`** (`dashboard/src/lib/route-auth.ts`) — the
  Origin-allowlist + Bearer-token gate li-outbound introduced; the
  consolidation extended it to every mutating dashboard route, replacing
  x-outbound's parallel `checkAuth` helper (`auth-gate.ts` was deleted).
- **`gbrain`** (Postgres + pgvector knowledge graph) — already on
  `consolidate-features`; the 4 merges added new tools (`gbrain_repair`,
  `audit_services`, `disable_service`, `enable_service`,
  `restart_dashboard`, `memory_status`, `reduce_memory`) that talk to it
  via the existing `spawnGbrain` mutex.

For the merge conflicts that came out of these intersections, see
[`MERGE_CONFLICTS.md`](../../MERGE_CONFLICTS.md) at the repo root.
For the memory-leak audit driven by the new code, see
[`MEMORY_AUDIT.md`](../../MEMORY_AUDIT.md).
