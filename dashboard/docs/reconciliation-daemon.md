# Reconciliation Daemon — Operator Runbook

The reconciliation daemon (`reconciliation_cycle` flow) runs every 15 minutes,
cross-references Granola transcripts and recent emails against Hyper memory,
and uses Qwen-72B (Lambda Labs) to autonomously correct contradicted facts and
answer open questions in Hyper.

This is a back-end loop. There is no UI surface; operators manage it via the
six API endpoints under `/api/reconciliation/*` (auth-gated by `withRouteAuth`).

## Architecture at a glance

```
Cron tick (every 1 min)
    └── scheduler picks reconciliation_cycle when 15-min cron is due
            └── reconciliationCycleFlow → runCycle()
                    ├── readState / readSettings
                    ├── readTranscriptsSince(state.lastCycleAt)   ← Granola
                    ├── leadsLast24hCount via openLeadsDb         ← email/leads.sqlite
                    ├── hyperAsk("dump all current facts...")     ← claude -p
                    ├── hyperListOpenQuestions()                  ← claude -p
                    ├── compareSources → proposeReconciliations   ← Lambda Qwen-72B
                    ├── for each proposal ≥ confidence threshold:
                    │       ├── hyperCorrect(memoryRef, newValue, reason)
                    │       └── getAudit().record({ actor: "daemon", ... })
                    └── writeState
```

## Where things live

| What | Path | Override |
| --- | --- | --- |
| Persistent state | `~/.openclaw/dashboard/reconciliation/state.json` | `RECONCILIATION_STATE_PATH` |
| Settings | `~/.openclaw/dashboard/settings/reconciliation.json` | `RECONCILIATION_SETTINGS_PATH` |
| Audit log (shared) | `~/.openclaw/dashboard/audit.sqlite` | `AUDIT_DB` |
| Granola input | `~/Library/Application Support/Granola/cache-v6.json` | `GRANOLA_ROOT` (parent dir) |
| Email input | `~/.openclaw/dashboard/leads.sqlite` | — |
| Claude binary | `env.CLAUDE_BIN` (default `/opt/homebrew/bin/claude`) | `CLAUDE_BIN` |
| Lambda Qwen | `env.LAMBDA_BASE_URL` + `env.LAMBDA_MODEL` | `LAMBDA_BASE_URL`, `LAMBDA_MODEL` |

## Default settings

| Setting | Default | Range |
| --- | --- | --- |
| `cycleIntervalMinutes` | 15 | 1..1440 |
| `maxAutoCorrectsPerCycle` | 10 | 0..100 |
| `maxAutoCorrectsPerDay` | 80 | 0..1000 |
| `autoCorrectConfidenceThreshold` | 0.85 | 0..1 |
| `emailDigestMinConfidence` | 0.5 | 0..1 |

## API endpoints

All require `Authorization: Bearer $OPENCLAW_TOKEN` (or the dashboard session cookie).

### `GET /api/reconciliation/status`

Returns running flag, last/next cycle timestamps, today's counters, and a
3-source health summary (qwen / granola / outlook). `running` is
`state.enabled && !state.lastError`.

### `POST /api/reconciliation/run`

Triggers an immediate cycle. Awaits completion. Body: empty.
Response: `{ ok, result: CycleResult }`. Errors → 500 with `{ ok:false, error }`.

### `GET /api/reconciliation/pause`

Returns `{ enabled: boolean }` from current state.

### `POST /api/reconciliation/pause`

Body: `{ enabled: boolean }`. Toggles `state.enabled`. Persists state.
Bad body → 400.

### `GET /api/reconciliation/audit?limit=N`

Returns the most recent reconciliation events (actionType
`reconciliation-correct | reconciliation-answer | reconciliation-error`).
Default limit 50, max 200.

### `GET /api/reconciliation/sources`

Probes each ground-truth source. Granola ok = `readTranscriptsSince` doesn't
throw. Email ok = `leads.sqlite` opens. Hyper ok = `claude` binary is
executable at `env.CLAUDE_BIN`. **Hyper probe does NOT shell out to claude
itself** (that would take ~10s and block status checks).

### `GET/POST /api/reconciliation/settings`

GET returns current settings. POST accepts a partial; each numeric field is
range-validated, then merged via `writeSettings`. Bad input → 400.

## Starting / stopping

### Start (in a normal `bun run dev` session)

The scheduler boots automatically on first request to any `/api/*` route
(via `ensureBooted` in `src/server/boot.ts`). The first
`reconciliation_cycle` tick will fire on the next 15-min cron boundary
after the daemon comes up. To force an immediate run:

```bash
curl -X POST -H "Authorization: Bearer $OPENCLAW_TOKEN" \
  http://localhost:3000/api/reconciliation/run
```

### Stop (pause autonomous corrections)

```bash
curl -X POST -H "Authorization: Bearer $OPENCLAW_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"enabled": false}' \
  http://localhost:3000/api/reconciliation/pause
```

This sets `state.enabled = false`. The cron will continue ticking but every
`runCycle` call returns `{ skipped: true, reason: "paused" }` immediately.
Resume by POSTing `{"enabled": true}`.

## Daily caps & guardrails

- `autoCorrectConfidenceThreshold` (default `0.85`): proposals below this
  are dropped before any `hyperCorrect` call.
- `maxAutoCorrectsPerCycle` (default `10`): hard cap per cycle. Excess
  proposals are sliced off, never executed.
- `maxAutoCorrectsPerDay` (default `80`): once `state.autoCorrectsToday`
  reaches this, all subsequent cycles for the rest of the UTC day return
  `{ skipped: true, reason: "daily-cap" }`. Counters reset on UTC midnight.
- `inFlight` lock: only one `runCycle` may run at a time within a single
  process. Concurrent calls return `{ skipped: true, reason: "already-running" }`.

## Audit log entries

Every applied proposal generates one of:

- `actionType: "reconciliation-correct"` — Hyper fact updated
- `actionType: "reconciliation-answer"` — Hyper open question answered
- `actionType: "reconciliation-error"` — proposal application failed (per-
  proposal `hyperCorrect` rejection, full-cycle Qwen error, etc.)

Actor is always `"daemon"`. Session ID is `"reconciliation-cycle"`. The
`text` field is human-readable (e.g. `"[reconciliation] correct
hyper://team-pricing: ..."`). The `raw` field carries the full proposal
with evidence snippets truncated to 200 chars each.

Tail recent entries:

```bash
curl -H "Authorization: Bearer $OPENCLAW_TOKEN" \
  http://localhost:3000/api/reconciliation/audit?limit=20 | jq
```

## Troubleshooting

### `running: false` and `lastError` is set

Look at `lastError` first. Common causes:

- **`claude exited 1: ...`** → the `claude` CLI rejected the prompt. Check
  that `mcp__hyper__ask` is wired in your Claude Code config and that
  Hyper is reachable.
- **`Lambda 401`/`429`** → check `LAMBDA_API_KEY` (env or keychain). Quota
  exhausted resets daily.
- **`granola read failed: ...`** → Granola desktop hasn't been opened
  recently OR cache schema changed; daemon falls back to empty granola
  facts but logs the warn once.

### Cycles stuck on "already-running"

A previous `runCycle` invocation didn't release the in-memory
`inFlight` lock — usually because the dashboard process was killed
mid-cycle. Restart `bun run dev`.

### "Daily cap" hit unexpectedly early

- Check `state.autoCorrectsToday` via `/api/reconciliation/status`.
- If a recent settings change lowered `maxAutoCorrectsPerDay` below the
  current count, the daemon respects the new cap immediately.
- Counters reset on UTC midnight; the cap is wall-clock, not
  per-cycle.

### "Hyper probe" reports false in `/sources` but writes work

The probe checks only that `claude` is executable at `env.CLAUDE_BIN`.
If it returns false, set `CLAUDE_BIN` to the actual binary path or
install Claude Code at `/opt/homebrew/bin/claude`.

## Reading state directly

```bash
cat ~/.openclaw/dashboard/reconciliation/state.json | jq
cat ~/.openclaw/dashboard/settings/reconciliation.json | jq
```

Both files are atomic-write safe: writes go to a unique
`<file>.<pid>.<ts>.<rand>.tmp` and `rename` swaps them in place.

## Costs

Each cycle:
- 2× `claude -p` calls (hyperAsk for facts, hyperListOpenQuestions) → ~10–20s
  total. Each call is a Claude Code session — counts against the user's
  Claude quota.
- 1× Lambda Labs Qwen-72B call (`compareSources`) → ~1–3s, ~5–20K tokens
  input + a few hundred output. Lambda billing.
- Up to `maxAutoCorrectsPerCycle` additional `claude -p` calls for
  `hyperCorrect` writes — capped at 10 by default.

At default settings (15 min interval, 10 corrects/cycle cap, 80/day cap):
≤ 8 cycles × 2 reads + 80 writes = ≤ 96 `claude -p` calls/day worst case.
≤ 96 Qwen calls/day. Most cycles will be no-ops (no proposals) and cost
much less.

## Deactivating cleanly

To remove the daemon entirely from the scheduler without code changes,
remove or comment the `reconciliation_cycle` entry in
`dashboard/src/lib/flows/registry.ts`. The route handlers will still work
but no cron tick will trigger `runCycle`.
