# Backend Infrastructure — Handoff

Scope: backend plumbing only. Flow scheduler, auto-deploy pipeline, pacer (outbound queue), permission watcher, audit log, app janitor / memory control, locks, JSONL store/watcher, spawn helpers, chat sessions. Does NOT cover email/LinkedIn/X channel flows, MCP, knowledge graph, dashboard UI, or the approval-bridge process.

Repo paths are absolute. Citations are `path:line`. Unknowns are explicitly flagged.

---

## TL;DR (5 bullets)

1. **Everything runs in one Node process.** The flow scheduler is an in-process `setInterval(60_000)` loop registered at boot (`dashboard/src/lib/flows/scheduler.ts:52`, started from `dashboard/src/server/boot.ts:23`). There is no external cron. Restarting the dashboard restarts the scheduler — work timed-out at the 10-minute watchdog (`scheduler.ts:213`) keeps running in the background after restart because `withTimeout` does NOT cancel the promise (see `scheduler.ts:288-307` for the "do not release inFlight on timeout" rationale).
2. **Auto-deploy is the only out-of-process job.** A LaunchAgent (`ai.openclaw.auto-deploy`, `StartInterval=3600`, plist template `dashboard/scripts/templates/ai.openclaw.auto-deploy.plist.template`) runs `dashboard/scripts/auto-deploy.sh` hourly. It hard-resets `~/.openclaw/deploy/openclaw` to `origin/main`, conditionally `npm install`s, runs `npm run build`, then `launchctl kickstart -k`s the dashboard agent. Single-flight `mkdir`-based lock at `~/.openclaw/deploy/.lock.d`. Stash-before-reset (`auto-deploy.sh:184-195`) protects against accidental edits in the deploy clone.
3. **The pacer is per-channel and email-only meaningful in this scope.** `dashboard/src/lib/pacer/worker.ts` runs one async loop per channel (`email`, `linkedin`, intentionally NOT `x` — `worker.ts:70`). Sources: `csv`, `leads`, `ai-prompt` (and `email-campaign`, owned by the email agent). Burst pacing is Poisson exponential (`pacer/burst.ts:13`). Queue files are `~/.openclaw/dashboard/channels/<channel>/queue.jsonl` + `sent.jsonl`; locking is in-process (`withQueueLock`) PLUS `withOsFileLock` for cross-process. Sending crashes are handled by a "sending" journal row pattern (`worker.ts:282-296`); orphans are reconciled with synthetic error rows on next start (`worker.ts:85-109`).
4. **Permission watcher = macOS TCC auto-clicker.** `dashboard/src/lib/permission-watcher/index.ts` polls for OS permission dialogs (System Events) after a 10s grace, then either auto-clicks Allow (mode=auto + bundle allow-listed), asks the user via Telegram (mode=ask, 5min timeout), or does nothing (mode=off). State at `~/.openclaw/dashboard/permission-state.json`. Heavy concurrency-safety work post BUG_AUDIT #021/22/23/29/079: dialog re-detection before every click, dialog-level dedup, per-watch AbortSignal, anomaly brake (>3 auto-allows / 60s disables auto for 1h — `permission-watcher/state.ts:32-36`).
5. **Audit log is sqlite (better-sqlite3) with an FTS5 mirror.** `dashboard/src/lib/audit-log.ts` opens `~/.openclaw/dashboard/audit.sqlite` (path from `env.AUDIT_DB`). DEGRADED-AUDIT contract (D#13, lines 1-17): when init throws, callers get a no-op stub and `globalThis.__openclawAuditDegraded` flips true. Retries with exponential backoff (60s → 10m). `assertAuditOrFail()` is the fail-closed path for security-sensitive routes. Note: there is **also** a separate `dashboard/src/server/audit.ts` event store (used by `/api/audit/route.ts:6`); these are two distinct stores and the relationship is unclear (see Open Questions in §Audit log).

---

## Flow registry — complete table

Source: `dashboard/src/lib/flows/registry.ts:49-290`. Cron syntax follows `dashboard/src/lib/flows/cron-expr.ts` (5-field, but DOW `7` is rejected — BUG_AUDIT #024 still open at audit time; verify if it has since been patched).

| Flow name | Cron (default) | Handler file:line | Key external deps | Status |
|-----------|----------------|--------------------------------------------------|----------------------------------------------------------|--------|
| `ship_via_claude_code` | chat-only (null) | `dashboard/src/lib/flows/ship-via-claude.ts:1` | Claude Code CLI (`CLAUDE_BIN`), `gh`, git in workspace | Used. Branch/SHA validators added per BUG_AUDIT #025. |
| `ship_via_codex_use` | chat-only (null) | `dashboard/src/lib/flows/ship-via-codex-use.ts:1` | Codex.app, peekaboo, `gh`, git | Used via /codex-use skill. Long-running (30min default). |
| `triage_pr_comments` | `*/15 * * * *` | `dashboard/src/lib/flows/triage-pr-comments.ts:1` | `gh`, Claude Code, git stash | Wired; stashes workspace mid-run. |
| `daily_brief` | `0 8 * * *` | `dashboard/src/lib/flows/daily-brief.ts:1` | `getAudit()`, gbrain CLI, `gh`, Lambda Qwen, Telegram | Wired; degrades when LAMBDA_* unset. |
| `bug_to_fix` | chat-only | `dashboard/src/lib/flows/bug-to-fix.ts:1` | gbrain CLI, `shipViaClaude` | Used by Telegram bot. |
| `screenshot_regression` | `0 * * * *` | `dashboard/src/lib/flows/screenshot-regression.ts:1` | local HTTP to dashboard (`baseUrl`), sha256 hash | Wired; baselines in `~/.openclaw/dashboard/screenshot-baselines/`. |
| `research_then_brief` | chat-only | `dashboard/src/lib/flows/research-then-brief.ts:1` | Lambda Qwen, gbrain put | Wired. |
| `sweep_tool_failures` | `0 */6 * * *` | `dashboard/src/lib/flows/sweep-tool-failures.ts:1` | `getAudit()`, optional `shipViaClaude` | Wired. |
| `self_check` | `0 3 * * *` | `dashboard/src/lib/flows/self-check.ts:1` | Codex headless (`codex exec`), Lambda Qwen, `shipViaClaude` | Has hard 20-min timeout (`self-check.ts:58`). |
| `memory_audit` | `*/15 * * * *` | `dashboard/src/lib/flows/memory-audit.ts:1` | `process.memoryUsage()`, `~/.openclaw/memory-audit/history.jsonl`, Telegram | Wired. |
| `email_lead_sweep` | `*/15 * * * *` | `dashboard/src/lib/flows/email-lead-sweep.ts` | Outlook OAuth | **Out of scope (email agent).** |
| `leads_profile_sync` | `*/5 * * * *` | `dashboard/src/lib/flows/leads-profile-sync.ts` | leads.sqlite, Granola, Qwen | **Out of scope (email agent).** |
| `email_reply_matcher` | `*/5 * * * *` | `dashboard/src/lib/flows/email-reply-matcher.ts` | Outlook | **Out of scope (email agent).** |
| `linkedin_acceptance` | `*/30 * * * *` | `dashboard/src/lib/flows/linkedin-acceptance.ts` | Playwright | **Out of scope (LinkedIn agent).** |
| `linkedin_replies` | `0 */2 * * *` | `dashboard/src/lib/flows/linkedin-replies.ts` | Playwright | **Out of scope.** |
| `linkedin_auto_withdraw` | `0 */6 * * *` | `dashboard/src/lib/flows/linkedin-auto-withdraw.ts` | Playwright | **Out of scope.** |
| `x_likes_poll` | `0 */6 * * *` | `dashboard/src/lib/x-likes/flows.ts` | Playwright X profile | **Out of scope (X agent).** |
| `x_drafts_generate` | `0 6 * * *` | `dashboard/src/lib/x-likes/flows.ts` | Lambda Qwen | **Out of scope.** |
| `x_replies_scan` | `*/30 * * * *` | `dashboard/src/lib/x/replies-flow.ts` | Playwright | **Out of scope.** |
| `reconciliation_cycle` | `*/15 * * * *` | `dashboard/src/lib/flows/reconciliation-cycle.ts` | Granola, Hyper, Qwen | **Out of scope (knowledge agent).** |

Every flow is registered in the same `FLOWS: Record<string, FlowEntry>` map (`registry.ts:49`) and dispatched through the same scheduler tick + the same manual trigger `/api/flows/[name]` route.

---

## Sub-features

### Flow scheduler (in-process)

**Goal.** Run registered cron flows from inside the dashboard's Node process.

**Files.**
- `dashboard/src/lib/flows/scheduler.ts:1-309` — start/stop, tick loop, in-flight tracking, watchdog.
- `dashboard/src/lib/flows/registry.ts:1-303` — flow table, dispatchers, `listFlows()`.
- `dashboard/src/lib/flows/automations-config.ts:1-312` — persisted enabled/cron/lastRunAt at `~/.openclaw/dashboard/automations.json`.
- `dashboard/src/lib/flows/cron-expr.ts` — 5-field parser; **BUG_AUDIT #024**: `7` rejected for DOW.
- `dashboard/src/lib/flows/_base.ts:1-334` — shared FlowResult shape, `notify()`, `resolveWorkspace()`, `flowSlug()`, `isValidBranchName()`.
- `dashboard/src/server/boot.ts:5,23-25` — `startScheduler()` wired into `ensureBooted()`.
- `dashboard/src/app/api/flows/[name]/route.ts:1-119` — manual trigger.
- `dashboard/src/app/api/flows/registry/route.ts:1-10` — list flows.
- `dashboard/src/app/api/flows/automations/route.ts:1-183` — install / enable / disable / set_cron / merge_args.

**APIs / commands / cron.**
- `GET /api/flows/registry` — list known flows + default cron.
- `GET /api/flows/automations` — installed state + lastRunAt + lastError.
- `POST /api/flows/automations` `{action: "install"|"install_all"|"enable"|"disable"|"set_cron"|"set_args"|"merge_args"|"set_default_notify"|"uninstall", name, ...}`.
- `POST /api/flows/[name]` `<args JSON>` — trigger immediately, body capped at 256 KB. Auth-gated (`withRouteAuth`).
- In-process: `setInterval(tick, 60_000)` registered once via a globalThis-pinned singleton (`scheduler.ts:22-25,52-54`).
- Tick guard: `tickInFlight` boolean prevents overlap (`scheduler.ts:65-79`). Per-flow guard: `inFlight: Set<string>` (`scheduler.ts:28,116`). Per-(name,workspace) guard at the HTTP route layer too (`api/flows/[name]/route.ts:27`).

**What works.**
- Cron parsing, `isDue` anchored at `lastRunAt`, bad-cron warnings deduped (`scheduler.ts:139-186`).
- BOOT_UUID-based stale lock reclaim (`scheduler.ts:12-15,126-135`); 30-minute stale window for crashed runs.
- Atomic write + cross-process lock on `automations.json` via `acquireCrossProcessLock` (`automations-config.ts:217-228`).
- mtime-based cache invalidation so an external editor's write is seen (`automations-config.ts:101-148`, BUG_AUDIT #113).
- Corrupt-file backup before save (`automations-config.ts:155-172`).
- 10-min `FLOW_TIMEOUT_MS` watchdog (`scheduler.ts:213,280`).
- Per-(flow, workspace) HTTP concurrency cap returns 429 on contention (`api/flows/[name]/route.ts:27,94-106`).

**What's broken / unfinished.**
- **BUG_AUDIT #024 (open or recently fixed — verify on `cron-expr.ts`):** `0 9 * * 7` (Sunday-7) is rejected. Operators expect 0-7 inclusive.
- **Timeout does NOT cancel work** — the flow promise keeps running after the watchdog fires (deliberate; see `scheduler.ts:298-307`). A hung flow's slot leaks for the boot lifetime. No detection of "ran past 10min and is still running" alert.
- **Single-process assumption.** Two dashboards on the same `~/.openclaw` will both tick; the cross-process file lock + BOOT_UUID checks prevent same-flow duplicates but the design is single-instance.
- **No audit row written for scheduler ticks.** Operators only see `console.log("[scheduler] firing flow:", name)` in stderr.
- `set_args` is full replace; `merge_args` is shallow merge — easy footgun (`automations/route.ts:159-179`).
- Flow registry has no `defaultArgs` declaration; "required-args" detection is heuristic (`api/flows/[name]/route.ts:85-93`).

**Required env / secrets / external services.**
- `OPENCLAW_TOKEN` (route auth) — Keychain `openclaw-dashboard / OPENCLAW_TOKEN`.
- Per-flow deps below.

**How to run it locally.**
```bash
# start dashboard (scheduler boots with it)
cd dashboard && bun run dev

# enable a flow
curl -s -H "Authorization: Bearer $OPENCLAW_TOKEN" \
  -d '{"action":"install","name":"memory_audit"}' \
  -H 'content-type: application/json' \
  http://127.0.0.1:18790/api/flows/automations

# manual fire
curl -s -H "Authorization: Bearer $OPENCLAW_TOKEN" \
  -d '{}' -H 'content-type: application/json' \
  http://127.0.0.1:18790/api/flows/memory_audit
```

**Stress-test scenarios.**
1. Install all 20+ flows at once via `action:"install_all"`, watch for any tick that exceeds 60s (delayed next tick) — single async tick guard.
2. Set a flow to `cron:"* * * * *"` and `mutex` it (force long run) — verify duplicate-fire prevention across boot (`isProbablyRunningElsewhere`).
3. Corrupt `~/.openclaw/dashboard/automations.json` with `echo "{bad" >> ...` — verify backup + empty-state fallback (`automations-config.ts:155-172`).
4. Kill the process mid-flow (during the 10-min watchdog window) and restart — verify `lastStartedAt` reclaim path is taken (>30min wait).
5. Two dashboards on the same `~/.openclaw` dir running concurrently with `install_all` — verify last-writer doesn't wipe `lastRunAt`.

**Open questions.**
- Is `cron-expr.ts` BUG_AUDIT #024 (`7` for Sunday) fixed? Search the code; it was open at audit time.
- Should the scheduler emit audit rows for tick start/end? Today nothing surfaces in `/api/audit`.

---

### Auto-deploy (LaunchAgent + script)

**Goal.** Keep the production install on `origin/main` — hourly fetch, build, kickstart the dashboard process.

**Files.**
- `dashboard/scripts/install-auto-deploy.sh:1-310` — one-time operator bootstrap (clones, renders plists, keychain bootstrap, first deploy).
- `dashboard/scripts/auto-deploy.sh:1-288` — hourly script run by LaunchAgent.
- `dashboard/scripts/templates/ai.openclaw.auto-deploy.plist.template:1-46` — LaunchAgent (3600s interval).
- `dashboard/scripts/templates/ai.openclaw.dashboard.plist.template` — long-running dashboard agent.
- `dashboard/scripts/templates/dashboard-launcher.sh.template` — script the dashboard plist invokes.
- `dashboard/src/lib/auto-deploy.ts:1-367` — TS helpers (status read, log tail, launchctl probe, bootstrap/bootout/kickstart).
- `dashboard/src/app/api/auto-deploy/status/route.ts:1-20` — status + launchctl state + log tail.
- `dashboard/src/app/api/auto-deploy/run/route.ts:1-92` — manual trigger (spawns the shell script detached).
- `dashboard/src/app/api/auto-deploy/pause/route.ts:1-7` — `launchctl bootout`.
- `dashboard/src/app/api/auto-deploy/resume/route.ts` — `launchctl bootstrap`.

**APIs / commands / cron.**
- LaunchAgent label `ai.openclaw.auto-deploy`, `StartInterval=3600`, plist at `~/Library/LaunchAgents/ai.openclaw.auto-deploy.plist` (per `auto-deploy.ts:33`).
- `GET /api/auto-deploy/status` → `{ status, launchctl, logTail }`.
- `POST /api/auto-deploy/run` — async-spawns `/bin/bash auto-deploy.sh` detached; minimal env unless `AUTO_DEPLOY_FULL_ENV=1` (`run/route.ts:41-56`).
- `POST /api/auto-deploy/pause` / `POST /api/auto-deploy/resume`.

**What works.**
- Atomic deploy-status writes via Python `os.replace` (`auto-deploy.sh:96-101`).
- Single-flight `mkdir` lock at `~/.openclaw/deploy/.lock.d` with pid file (`auto-deploy.sh:113-128`); no TOCTOU because we never auto-reclaim — operator must `rm -rf` manually.
- Stash-before-reset preserves accidental edits in the deploy clone (`auto-deploy.sh:184-195`); the resulting stash ref appears in the status JSON.
- Skip `npm install` when `package-lock.json` SHA is unchanged AND `node_modules/.package-lock.json` is current; also accepts a bun-installed tree (`auto-deploy.sh:235-249`).
- `BUG_AUDIT #131` fix: bounded log tail (`auto-deploy.ts:84-110`) — reads only the trailing window instead of slurping the whole log.
- `BUG_AUDIT #051` fix: distinguishes "service not loaded" from "probe failed" (timeout / permission / missing binary) (`auto-deploy.ts:140-219`).
- Plist backups kept (5 newest), automatic prune in install script (`install-auto-deploy.sh:148-188`).
- Secret bootstrap creates `OPENCLAW_TOKEN` + `APPROVAL_BRIDGE_TOKEN` in the macOS keychain on first install (`install-auto-deploy.sh:218-269`).
- Sanitizer redacts keys + `Bearer` tokens from surfaced error messages (`auto-deploy.ts:221-252`).

**What's broken / unfinished.**
- **Settings UI "AutoDeployPanel" is missing** — FEATURE_AUDIT §D explicitly notes the panel component is NOT present in `dashboard/src/components/settings/`; the API works but there is no UI surface.
- `auto-deploy.sh` uses `npm install` not `bun install`, but `dashboard/bun.lock` exists — the npm-install skip predicate handles bun-managed trees, but a clean clone will run `npm install` not `bun install`. Verify whether this matches operator intent.
- Manual `/api/auto-deploy/run` does **not** check launchctl state, so it can run concurrently with the cron tick — the shell-level mkdir lock catches this (exits 0), but the API response is `{accepted: true}` regardless, hiding the no-op.
- The first-time install runs an immediate `auto-deploy.sh` which builds before the dashboard agent is bootstrapped (`install-auto-deploy.sh:286-293`); a build failure here leaves the dashboard plist un-loaded.
- Log file `auto-deploy.log` has no rotation. Long-lived installs grow this until the `readLogTail` bounded-read kicks in to keep memory sane, but disk is unbounded.

**Required env / secrets / external services.**
- `npm`, `node`, `git`, `python3`, `bash`, `openssl`, `/usr/bin/security`, `/usr/bin/plutil`, `/bin/launchctl`.
- Keychain service `openclaw-dashboard`, accounts `OPENCLAW_TOKEN` and `APPROVAL_BRIDGE_TOKEN`.
- Network access to `https://github.com/<owner>/openclaw.git`.

**How to run it locally.**
```bash
# bootstrap (operator-only; mutates ~/Library/LaunchAgents)
bash /Users/<you>/AstraeaWin/dashboard/scripts/install-auto-deploy.sh

# manual deploy
bash ~/.openclaw/deploy/openclaw/dashboard/scripts/auto-deploy.sh

# manual via API
curl -s -H "Authorization: Bearer $OPENCLAW_TOKEN" -X POST \
  http://127.0.0.1:18790/api/auto-deploy/run

# status
curl -s -H "Authorization: Bearer $OPENCLAW_TOKEN" \
  http://127.0.0.1:18790/api/auto-deploy/status | jq

# pause/resume
launchctl bootout    gui/$(id -u)/ai.openclaw.auto-deploy
launchctl bootstrap  gui/$(id -u) ~/Library/LaunchAgents/ai.openclaw.auto-deploy.plist
```

**Stress-test scenarios.**
1. Trigger `/api/auto-deploy/run` 20× in 5s — verify only one shell process runs (single-flight `mkdir` lock).
2. Write 40 MB of junk into `~/.openclaw/logs/auto-deploy.log` — verify `readLogTail(20)` stays under 1 MB allocation (`READ_LOG_TAIL_MAX_BYTES`).
3. Make `~/.openclaw/deploy/openclaw` dirty (touch unstaged file) — verify stash path runs and `stashRef` appears in `deploy-status.json`.
4. Break the launchctl path (`PLIST_DIR` missing) — verify `readLaunchctlState` returns `installed:false` + `error/errorKind` correctly classified.
5. Run as root (`process.getuid()===0`) — verify `kickstartAutoDeploy` throws with "requires a real launchd user session" (`auto-deploy.ts:281-287`).

**Open questions.**
- Should manual `/api/auto-deploy/run` skip when an LA tick is already running, or queue?
- Where is auto-deploy log rotation expected to happen — operator cron, or should we add `newsyslog`?
- The script runs `npm` but bun is installed — intentional or stale?

---

### Pacer outbound queue

**Goal.** A general-purpose per-channel outbound send queue with Poisson-distributed pacing, quiet hours, and crash-safe state.

**Files.**
- `dashboard/src/lib/pacer/worker.ts:1-455` — per-channel async loop, `dispatch()`, AbortSignal threading, sending-row journal, reconciliation.
- `dashboard/src/lib/pacer/queue.ts:1-312` — JSONL queue + sent files, `enqueueIfNew` / `enqueueManyIfNew`, withQueueLock + withOsFileLock.
- `dashboard/src/lib/pacer/settings.ts:1-163` — `pacer.json` config (enabled/burst/quiet/source) per channel.
- `dashboard/src/lib/pacer/burst.ts:1-62` — Poisson delay, DST-safe quiet-hours math.
- `dashboard/src/lib/pacer/sources/csv.ts:1-59` — `TARGETS_HEADER` CSV import.
- `dashboard/src/lib/pacer/sources/leads.ts:1-163` — enqueue from leads.sqlite + post-send `markLeadSent`.
- `dashboard/src/lib/pacer/sources/ai-prompt.ts:1-124` — Lambda Qwen → JSON array → enqueueIfNew.
- `dashboard/src/lib/pacer/sources/email-campaign.ts` — **owned by email agent, out of scope.**

**APIs / commands / cron.**
- The pacer worker is started on demand via `startWorker(channel)`; not on boot. Lookup callers via grep on `startWorker` — typically `/api/channels/<channel>/worker/start` and the dashboard settings UI.
- Queue files live at `~/.openclaw/dashboard/channels/<channel>/queue.jsonl` and `sent.jsonl`.
- Settings at `~/.openclaw/dashboard/channels/<channel>/pacer.json`.
- `ChannelKey` is `"email" | "linkedin" | "x"` (`pacer/settings.ts:6`). `x` is hard-disabled at `worker.ts:70`.

**What works.**
- **Crash-safe send.** A `status:"sending"` row is appended to `sent.jsonl` BEFORE the queue item is popped (`worker.ts:277-296`). On restart, `reconcileStaleSending` rewrites orphans as synthetic `error` rows (`worker.ts:85-109`) — does not auto-re-queue (operator decides).
- **Dedupe.** `sourceRef` is unique across `queue.jsonl` + `sent.jsonl`; `enqueueManyIfNew` builds the dedupe set once for batch imports (`queue.ts:258-303`).
- **Cross-process locking.** Every claim wraps both `withQueueLock` (in-process mutex) AND `withOsFileLock` with 10s timeout (`worker.ts:278-296`).
- **AbortSignal threading.** `stopWorker` aborts in-flight Outlook AppleScript and Playwright LinkedIn (`worker.ts:156-190`, BUG_AUDIT #020, #034).
- **Sent-journal deduplication on read.** `readSent` collapses by id, prefers terminal status, keeps "sending" only if no terminal row (`queue.ts:80-114`, [D-24]).
- **Per-tick reconciliation BEFORE loop start** (`worker.ts:124-133`).
- **Quiet-hours DST-safe** by stepping minute-by-minute (`burst.ts:33-54`).

**What's broken / unfinished.**
- **BUG_AUDIT #026** (verify status): X gate path uses `withQueueLock("x")` only, not the OS lock — two dashboards could both claim the same X item. Pacer's own `x` channel is disabled but external gate code paths exist.
- **Lead-sent audit writes are on iCloud-prone path.** `~/Documents/openclaw-runs/leads/` is iCloud-synced; `markLeadSent` now uses async fs (`leads.ts:73-95`, [D-26]) but a stalled iCloud daemon will queue these writes.
- **No retry queue.** A `status:"error"` row stays in `sent.jsonl` forever; nothing reads it back. Manual re-enqueue is the only recovery.
- **Worker is single instance per channel per process.** Not horizontally scalable — but that matches everything else here.
- **`ai-prompt` source has no rate-limit** beyond `batchSize` (default 10, max 50). A malformed prompt that yields the same batch every tick will keep calling Lambda Qwen.
- **`generateFromPrompt` writes the result back via `patchPacer` even on partial parse failure** (`ai-prompt.ts:88-96`) — `lastRefreshAt` advances even when 0 candidates parsed.

**Required env / secrets / external services.**
- For `ai-prompt`: `LAMBDA_API_KEY`, `LAMBDA_BASE_URL`, `LAMBDA_MODEL`.
- For `email` channel: Outlook macOS app + AppleScript (`channels/email.ts`).
- For `linkedin`: logged-in Playwright profile at `~/.openclaw/dashboard/playwright/linkedin-profile`.
- For `leads`: `~/.openclaw/dashboard/leads.sqlite`.

**How to run it locally.**
```bash
# inspect current pacer config
cat ~/.openclaw/dashboard/channels/email/pacer.json

# enqueue a test item from CSV
curl -s -H "Authorization: Bearer $OPENCLAW_TOKEN" \
  -F "file=@targets.csv" \
  http://127.0.0.1:18790/api/channels/email/source/import

# manually start the worker (find the route; typically /api/channels/<ch>/worker)
curl -s -H "Authorization: Bearer $OPENCLAW_TOKEN" -X POST \
  http://127.0.0.1:18790/api/channels/email/worker?action=start

# inspect queue
jq -s '.' < ~/.openclaw/dashboard/channels/email/queue.jsonl
jq -s '.' < ~/.openclaw/dashboard/channels/email/sent.jsonl
```

**Stress-test scenarios.**
1. Enqueue 1000 items with `enqueueManyIfNew` — verify single OS-lock acquisition (`queue.ts:258-303`) and single appendFile.
2. Start two `node` processes both calling `enqueueIfNew` on the same `sourceRef` — verify exactly one item lands (cross-process dedupe).
3. Kill the process while a "sending" row is mid-AppleScript — verify next start synthesizes an "error" row, not a duplicate "sending".
4. Set `quietHoursLocal:"22-7"` and force `Date.now()` to 21:55 with `burstWindowMinutes:30` — verify post-sleep recheck bounces back to quiet wait (`worker.ts:244-261`).
5. Corrupt a row in `queue.jsonl` (`echo "{garbage" >>`) — verify `loadList` skips one line, warns, and keeps reading (`queue.ts:46-74`).

**Open questions.**
- Why is `x` an enum member when it's hard-disabled? Should be removed from `ChannelKey` or split.
- Operator-recovery UX for the synthetic `error` rows from `reconcileStaleSending` is unclear — no UI surfaces this yet.

---

### Permission watcher

**Goal.** Auto-handle macOS TCC permission dialogs that pop up during Codex / Claude / Conductor automation calls.

**Files.**
- `dashboard/src/lib/permission-watcher/index.ts:1-416` — public API + handleDialog logic.
- `dashboard/src/lib/permission-watcher/state.ts:1-100+` — persisted state (mode/allowlist/anomalyBrake/automationAccess).
- `dashboard/src/lib/permission-watcher/scheduler.ts:1-120+` — `PermissionScheduler`: grace + tick + tickInFlight + AbortControllers.
- `dashboard/src/lib/permission-watcher/detector.ts` — `detectOnce()` AppleScript scan.
- `dashboard/src/lib/permission-watcher/clicker.ts` — `clickButton(processName, "Allow"|"Don't Allow")`.
- `dashboard/src/lib/permission-watcher/ask.ts` — Telegram ask with AbortSignal (`askUser`).
- `dashboard/src/lib/permission-watcher/audit.ts` — `recordPermissionDecision` (writes to audit DB via reserved `perm.*` kind).

**APIs / commands / cron.**
- Internal API only — drivers (`codex-puppet.ts`, `codex-spawn.ts`, `codex-headless.ts`, `conductor-puppet.ts`) call `startWatching(callId, toolName)` / `stopWatching(callId)`.
- State at `~/.openclaw/dashboard/permission-state.json`.
- Polling: grace 10s, tick 5s, max 60s (`scheduler.ts:28-30`).
- Anomaly brake: >3 auto-allows / 60s → auto disabled for 1h (`state.ts` / `index.ts:196-210`).
- Reserved audit kind prefix `perm.*` cannot be written via public `/api/audit` (`api/audit/route.ts:42-44,101-106`).

**What works.**
- Dialog re-detection before every click (auto-allow `index.ts:185-196`, user-ask `index.ts:248-277`) — BUG_AUDIT #021, #029.
- Dialog-level dedup keyed on `(bundleId, target)` so two concurrent watchers can't both click — BUG_AUDIT #16 (`index.ts:135-178`).
- Per-watch AbortController so `stopWatching` cancels the in-flight Telegram ask — BUG_AUDIT #079 (`scheduler.ts:35-36,73-78`).
- `effectiveMode()` honors the anomaly brake (`state.ts:92-99`).
- Probe distinguishes granted/denied/unknown (BUG_AUDIT #023) (`index.ts:355-405`).

**What's broken / unfinished.**
- **BUG_AUDIT #022** (verify status): clicker still targets `window 1` of the process — even with re-detection, a same-process window-reorder during the AppleScript delay can land the click on the wrong window. `findPermissionDialog` exists (`index.ts:54-62`) but is not used in the click path.
- Default allowlist is hardcoded in `state.ts:23-29` (Codex, Claude, Conductor variants). New trusted clients require either editing the file or operator action via `setAllowlist`.
- `askUser` Telegram path requires `APPROVAL_BRIDGE_TOKEN` + bridge process running; without it the ask returns timeout-deny.
- No tests for actual AppleScript clicker (smoke test only).
- `runProbe` calls `osascript` synchronously — a denied Automation TCC adds a 4s timeout per call.

**Required env / secrets / external services.**
- macOS Automation TCC permission for the dashboard process (System Events).
- Approval-bridge running on `:18792` for ask mode.
- Telegram bot configured.

**How to run it locally.**
```bash
# read current state
cat ~/.openclaw/dashboard/permission-state.json | jq

# probe Automation access
curl -s -H "Authorization: Bearer $OPENCLAW_TOKEN" -X POST \
  http://127.0.0.1:18790/api/permission-watcher/probe   # verify route exists

# trigger by running a Codex headless call that needs Automation
curl -s -H "Authorization: Bearer $OPENCLAW_TOKEN" -X POST -d '{}' \
  http://127.0.0.1:18790/api/flows/self_check
```

**Stress-test scenarios.**
1. Trigger 5 concurrent Codex calls each requesting Automation — verify only one auto-Allow click per dedup window.
2. Switch mode from `ask` to `auto` mid-ask — verify the existing askUser still completes (the new mode applies to NEXT dialog).
3. Force `>3` auto-allows in 60s — verify anomaly brake trips and `effectiveMode` returns `"ask"` for the next hour.
4. Disable Automation TCC for the dashboard — verify `runProbe` returns `"unknown"` not `"granted"` (BUG_AUDIT #023).
5. Open a permission dialog manually (e.g., `osascript -e 'tell app "Finder" to ...'`) and stop the watching call mid-ask — verify the AbortController cancels and audit records `perm.stale-decision`.

**Open questions.**
- Is BUG_AUDIT #022 (window-1 click target) fixed yet? At audit time `findPermissionDialog` existed but wasn't wired into the click path.
- Where exactly does the dashboard surface "Automation access: denied" today? Verify the UI banner exists.

---

### Audit log (SQLite)

**Goal.** Append-only event store for session events, tool calls, permission decisions, security events.

**Files.**
- `dashboard/src/lib/audit-log.ts:1-428` — `AuditLog` class (better-sqlite3 + FTS5), `getAudit()` singleton with degraded fallback + retry.
- `dashboard/src/server/audit.ts` — a **separate** event store used by `/api/audit/route.ts`. Two stores coexist — see Open Questions.
- `dashboard/src/server/db/audit.db.ts` — sqlite handle for the server/audit store.
- `dashboard/src/app/api/audit/route.ts:1-155` — `GET` (list with limit/since/actor) + `POST` (caller-supplied event with reserved-prefix gating).
- `dashboard/src/app/api/audit/export/route.ts:1-75` — streamed NDJSON export with 5-min deadline.
- `dashboard/src/lib/audit-guard.ts` — `shouldAuditHealth` helper; **BUG_AUDIT #050** open at audit time: rejects IPv6 loopback (`::1`).
- DB file: `~/.openclaw/dashboard/audit.sqlite` (or `env.AUDIT_DB`).

**APIs / commands / cron.**
- `GET /api/audit?limit=&since=&actor=` → list events.
- `POST /api/audit` `{kind, what, actor, meta?, ts?}` — body capped 512 KB, meta capped 8 KB, kind ≤128, what ≤4 KB, ts windowed −7d / +5 min, `perm.*` prefix reserved.
- `GET /api/audit/export` → NDJSON stream.

**What works.**
- **Degraded mode (D#13).** If sqlite init throws, callers get a no-op stub; `isAuditDegraded()` returns true; retry with exponential backoff (`audit-log.ts:390-426`).
- `assertAuditOrFail()` fail-closed helper for security-critical routes.
- FTS5 lazy init with LIKE fallback (`audit-log.ts:128-216`).
- Smart FTS backfill only when row count drift detected (`audit-log.ts:156-168`).
- Streamed export with backpressure-respecting `pull()` and 5-min deadline (`api/audit/export/route.ts:25-66`).
- Watcher offset table (`watcher_state`) supports the JSONL watcher's resumable tail.

**What's broken / unfinished.**
- **Two-store split is confusing.** `dashboard/src/lib/audit-log.ts` (SessionEvent-shaped) and `dashboard/src/server/audit.ts` (kind/what/actor-shaped) coexist. `/api/audit/route.ts` uses the latter. Most internal callers (flows, permission-watcher.audit) use the former. The relationship between them at audit time is **unclear** — contractor should map this.
- **BUG_AUDIT #043:** events drop silently when DB degraded — `appendEvent` returns null and callers don't always check (`server/audit.ts:44-47`).
- **BUG_AUDIT #050:** `shouldAuditHealth` rejects IPv6 loopback (`audit-guard.ts:42-45`). Verify status.
- No DB rotation / archive — `audit.sqlite` grows forever. The bounded-tail read protects the dashboard but disk is unbounded.
- `recentSince` query is the only timestamp-indexed read; arbitrary date-range queries scan via the `idx_events_ts` index but no upper bound parameter.

**Required env / secrets / external services.**
- `better-sqlite3` native module (Linux/macOS).
- FTS5-enabled sqlite build (vendored with `better-sqlite3` — verify).
- `env.AUDIT_DB` (defaults to `~/.openclaw/dashboard/audit.sqlite`).

**How to run it locally.**
```bash
# read recent events
curl -s -H "Authorization: Bearer $OPENCLAW_TOKEN" \
  'http://127.0.0.1:18790/api/audit?limit=10' | jq

# post an event
curl -s -H "Authorization: Bearer $OPENCLAW_TOKEN" \
  -H 'content-type: application/json' \
  -d '{"kind":"test.smoke","what":"hello","actor":"user"}' \
  http://127.0.0.1:18790/api/audit

# inspect sqlite
sqlite3 ~/.openclaw/dashboard/audit.sqlite "SELECT actor, COUNT(*) FROM events GROUP BY actor;"
```

**Stress-test scenarios.**
1. `chmod 000 ~/.openclaw/dashboard/audit.sqlite` and call `getAudit()` — verify degraded stub installs, retry path activates after 60s.
2. POST 10 MB body — verify 413 from `boundedJsonBody` envelope (`api/audit/route.ts:16,57-63`).
3. Submit `{kind:"perm.user-allow",...}` via public POST — verify 400 (reserved prefix).
4. Drift the FTS table (delete a row from `events_fts` directly) and restart — verify backfill heals (`audit-log.ts:156-168`).
5. Open 50 concurrent `GET /api/audit/export` streams — verify each respects the 5-min deadline and emits `_truncated` marker.

**Open questions.**
- What is the relationship between `lib/audit-log.ts` and `server/audit.ts`? Same DB? Different tables? Migration path? The two-store split is the biggest single source of confusion in this surface.
- Is the FTS5 trigger on UPDATE causing a write amplification problem? `events_au` deletes-then-inserts for every update. We don't update often, but worth measuring.
- Audit UI: per scope, the data model is yours but the rendering page is owned by the frontend agent. `dashboard/src/app/audit/` was checked at audit time and is **empty** (no `page.tsx` found). Confirm with frontend agent.

---

### App janitor / memory control

**Goal.** Two related self-care subsystems:
- **App janitor** (`app-janitor.ts`): periodically quit idle non-essential macOS apps so the dashboard host stays responsive.
- **Memory control** (`memory-control.ts`): reduce dashboard heap on demand (gentle/aggressive/restart).

**Files.**
- `dashboard/src/lib/app-janitor.ts:1-300+` — tick loop, `JanitorConfig`, `TickReport`. State at `~/.openclaw/app-janitor-state.json`.
- `dashboard/src/lib/memory-control.ts:1-80+` — `REDUCE_MODES`, `snapshot`, `forceGC`, `park` (calls `parkSubsystems` to stop scheduler + watcher).
- `dashboard/src/server/boot.ts:2,22` — `startJanitor()` wired into boot.

**APIs / commands / cron.**
- Janitor tick interval 5min (default), idle threshold 30min, both configurable via `JanitorConfig`. State written under cross-process file lock.
- Memory control: triggered via `/api/memory-control` or similar — verify route name (`memory-control.ts:3` imports `parkSubsystems` from `@/server/boot`).

**What works.**
- Per-app failed-quit exponential backoff (5min → 6h) — prevents janitor from hammering an app that ignores quit (`app-janitor.ts:35-37`).
- Cross-process advisory lock on state file (`app-janitor.ts:7`).
- Protected app list (`Finder`, `Dock`, `WindowServer`, `Conductor`, `Claude`, `Cursor`, `Code`) — won't be quit (`app-janitor.ts:15-29`).
- Memory reduce drains in-flight boot before parking (`memory-control.ts:50-60`, [D-1]).
- Strict launchd label validation regex (`memory-control.ts:63-71`).

**What's broken / unfinished.**
- App janitor TickReport is held only in `globalThis.__openclawJanitorLastReport` — not persisted. No history UI.
- Memory `restart` mode requires the LaunchAgent to actually relaunch (`KeepAlive`) — verify in dashboard plist.
- `validateLaunchLabel` is exported but only used in `memory-control.ts` — not threaded through to the auto-deploy paths.

**Required env / secrets / external services.**
- macOS `/usr/bin/osascript` for app list + quit.
- LaunchAgent KeepAlive for `restart` mode to actually restart.

**How to run it locally.**
```bash
# inspect janitor state
cat ~/.openclaw/app-janitor-state.json | jq

# memory snapshot (find exact route)
curl -s -H "Authorization: Bearer $OPENCLAW_TOKEN" \
  http://127.0.0.1:18790/api/memory-control
```

**Stress-test scenarios.**
1. Add a fake non-essential app to the lastFrontmostTs > idleThresholdMs and force a tick — verify quit attempt + failed-quit backoff.
2. Trigger `memory-control` reduce in "aggressive" mode while a flow is running — verify parkSubsystems waits for boot drain (D-1).
3. Set `tickIntervalMs` below the floor (30s) — verify clamped (`app-janitor.ts:34-36, 102-114`).

**Open questions.**
- Janitor protected list includes `Conductor` and `Code`/`Cursor`/`Claude` but not `Codex` — intended?
- Is the dashboard plist actually configured `KeepAlive=true`? Couldn't verify in this pass.

---

### Process / file / PID locks

**Goal.** Provide the locking primitives that prevent double-spends, duplicate scheduler ticks, and concurrent writes to state JSON files.

**Files.**
- `dashboard/src/lib/file-lock.ts:1-50+` — `withFileLock` (in-process per-path mutex), `withOsFileLock`, `atomicWrite`, `atomicWriteJson`, `appendJsonlLine`, `createAsyncMutex`.
- `dashboard/src/lib/cross-process-lock.ts:1-40+` — `acquireCrossProcessLock(path)` returns `LockRelease`; O_EXCL with polling.
- `dashboard/src/lib/pid-lock.ts:1-30+` — Per-process PID lock helper, consolidates the three prior copies (LinkedIn drip, LinkedIn profile-dir, X profile-dir).
- `dashboard/src/lib/process-lock.ts:1-30` — Atomic O_EXCL PID lock with stale-PID reclaim. Per-file reentrant depth counter (BUG_AUDIT #045).

**What works.**
- `withFileLock` map cleanup so long-lived processes don't leak entries (`file-lock.ts:46-50`).
- `pid-lock.ts` semantics: alive→fail, dead→unlink+retry, same-pid→idempotent (`pid-lock.ts:21-30`).
- Cross-process lock has poll + deadline + ENOSPC-safe cleanup (`cross-process-lock.ts:19-40`).

**What's broken / unfinished.**
- **BUG_AUDIT #033** (verify status): stale lock reclaim can unlink a live lock between read/stat and unlink. The mtime-fallback path is the weak point — the unparseable-PID branch unlinks without confirming file unchanged.
- No advisory file lock for arbitrary contention windows — `withOsFileLock` has 10s default timeout; callers throw on timeout.

**Stress-test scenarios.**
1. 100 concurrent `withFileLock(path, ...)` calls — verify Map size returns to 0 after settlement.
2. Corrupt a PID lock file with `garbage` content — verify reclaim path unlinks-and-retries (BUG_AUDIT #033 verification).
3. Hold a cross-process lock past its 10s timeout — verify caller throws (`enqueueIfNew` wraps this as `QUEUE_LOCK_TIMEOUT`).

---

### Spawn helpers (Claude / Codex / Conductor)

**Goal.** Wrap external CLI/GUI invocations so timeouts, signals, and permission-mode policies are uniform.

**Files.**
- `dashboard/src/lib/claude-spawn.ts:1-80+` — `runClaude` generator + `runClaudeOnce`. `ClaudePermissionMode` ("bypass"|"default"|"plan"). Default policy from `CLAUDE_DEFAULT_PERMISSION_MODE` env (D-76).
- `dashboard/src/lib/codex-spawn.ts` — Codex CLI wrapper.
- `dashboard/src/lib/codex-headless.ts:1-30+` — `runCodexExec` headless variant. **BUG_AUDIT #035**: prompt passed via stdin not argv to avoid `ps` exposure (96KB cap).
- `dashboard/src/lib/codex-puppet.ts:1-30+` — Drives Codex.app GUI via peekaboo + AppleScript.
- `dashboard/src/lib/conductor-puppet.ts:1-30+` — `guiExec` wrapper with bounded timeout + SIGKILL (BUG_AUDIT #087).
- `dashboard/src/lib/spawn-safe.ts` — `spawnWithStdinBody` helper used by `codex-headless`.
- `dashboard/src/lib/cwd-policy.ts` — `isAllowedCwd` for sandbox enforcement. **BUG_AUDIT #034** (verify): fails open on realpath errors.

**What works.**
- AbortSignal honored end-to-end with 5s SIGTERM→SIGKILL grace.
- Stdin-passing for prompts that may contain secrets (codex-headless, gbrain).
- Strict launchd-label allowlist regex (`memory-control.ts:63-71`).

**What's broken / unfinished.**
- BUG_AUDIT #034: `cwd-policy` realpath fail-open — verify status.
- `peekaboo` and `osascript` paths require macOS — Linux-only contractors need a stub layer.
- No retry/backoff in any spawn helper; callers must handle.

---

### Chat sessions

**Goal.** Persist per-session chat transcripts as JSONL files.

**Files.**
- `dashboard/src/lib/chat-sessions.ts:1-30+` — `~/.openclaw/chat-sessions/<id>.jsonl`, 2000-line cap per file, ID allowlist `[A-Za-z0-9_-]{8,64}`.

**What works.**
- ID length floor (≥8) prevents 1-char enumeration attacks.
- File lock + OS file lock + atomic write all available.

**What's broken / unfinished.**
- 2000-line cap is hard — rotation behavior unclear.
- No TTL / cleanup for abandoned session files.

---

### JSONL store + watcher

**Goal.** Generic JSONL helpers (`jsonl-store.ts`) and a chokidar-based tail watcher (`jsonl-watcher.ts`) that backfills audit events from gateway-managed session JSONLs.

**Files.**
- `dashboard/src/lib/jsonl-store.ts:1-40+` — `readJsonlFile`, `appendJsonlLine`, `rewriteJsonlAtomic`. Per-line parse so one bad row doesn't kill the file.
- `dashboard/src/lib/jsonl-watcher.ts:1-40+` — chokidar watcher with injectable `gbrainPut` + `auditRecord` (BUG_AUDIT #085 testability hook).

**What works.**
- Per-line parse resilience.
- Resumable tail via `watcher_state` table in audit DB (offsets stored, watcher seeks to them on start).
- Injectable deps for tests.

**What's broken / unfinished.**
- BUG_AUDIT #037: KGStore reports success after gbrain write failure (`mem0.ts:175-184` — out of scope here but watcher consumes this).
- Backfill depth (`WatcherOptions.backfillDays`) unclear on first-boot behavior.

---

## Per-flow notes

### daily_brief — `dashboard/src/lib/flows/daily-brief.ts:1-174`

- **Goal:** Last-24h summary to a channel. Sections: audit counts, gbrain highlights, open PRs, LM-summary.
- **APIs / cron:** `0 8 * * *` daily; `POST /api/flows/daily_brief`.
- **What works:** Step-timing wrapper, Lambda Qwen with explicit pre-check (`daily-brief.ts:127-132` — surfaces "LAMBDA_BASE_URL empty" before failing). `notify` step wrapped in `timeStep` so its failure surfaces (`daily-brief.ts:161-164`, BUG_AUDIT #118).
- **Broken / unfinished:** Long brief (>4KB) may exceed Telegram limit — not truncated. `gh pr list` requires `gh` auth in workspace.
- **Required env:** `LAMBDA_API_KEY`, `LAMBDA_BASE_URL`, `LAMBDA_MODEL`, gbrain CLI, `gh`, Telegram bot token.
- **Run locally:** `curl -s -H "Authorization: Bearer $OPENCLAW_TOKEN" -d '{"hours":24,"notify":{"channel":"telegram","recipient":"<chat-id>"}}' -H 'content-type: application/json' http://127.0.0.1:18790/api/flows/daily_brief`
- **Stress-test:** (1) `LAMBDA_API_KEY` unset → verify sentinel brief, (2) gbrain CLI missing → verify graceful degrade, (3) very long PR title with control chars → verify Telegram doesn't choke, (4) notify telegram bot token missing → verify `flow.ok=false`, (5) `gh` not authed → verify ok-flag.
- **Open:** Telegram message size cap not enforced anywhere upstream.

### screenshot_regression — `dashboard/src/lib/flows/screenshot-regression.ts:1-80+`

- **Goal:** Hash-diff dashboard pages against baselines stored at `~/.openclaw/dashboard/screenshot-baselines/`.
- **APIs / cron:** `0 * * * *`; default pages `/`, `/knowledge`, `/history?tab=events`, `/history?tab=transcripts`, `/settings`.
- **What works:** Path sanitization + hash suffix prevents baseline collision when query params differ ([D-21], `screenshot-regression.ts:76-79`). Install mode seeds baselines.
- **Broken / unfinished:** Hash-only diff: any innocuous DOM change (timestamp render) trips a regression. No image diff yet.
- **Required env:** `PORT` (defaults provided by `env.PORT`), or `baseUrl` arg.
- **Run locally:** `curl -s -X POST -H "Authorization: Bearer $OPENCLAW_TOKEN" -d '{"install":true}' http://127.0.0.1:18790/api/flows/screenshot_regression` then again without `install` flag.
- **Stress-test:** (1) Set `baseUrl` to non-listening port → verify graceful failure, (2) Delete one baseline file → verify next run recreates, (3) Add 50 pages → verify per-page step timing, (4) Inject a `?` vs `&` path collision → verify hash suffix prevents overwrite, (5) Read-only baseline dir → verify error surfaced.

### triage_pr_comments — `dashboard/src/lib/flows/triage-pr-comments.ts:1-120+`

- **Goal:** Poll open PRs you're a reviewer on; cluster review-comments per PR; rescue with Claude Code.
- **APIs / cron:** `*/15 * * * *`.
- **What works:** Stashes uncommitted changes BEFORE checkout (`triage-pr-comments.ts:75-83`); restoreOriginal refuses to pop if branch is gone (`triage-pr-comments.ts:88-110`, [D-22]). Hard-fails when workspace unresolved.
- **Broken / unfinished:** Iterates PRs serially — slow when many PRs are open. The "rescue" Claude run is per-cluster but no per-cluster budget cap.
- **Required env:** `gh` authed, Claude CLI binary, git workspace.
- **Run locally:** Set up a workspace with open PRs reviewer'd to you, then `curl -X POST -d '{"workspace":"openclaw","reportOnly":true}' http://127.0.0.1:18790/api/flows/triage_pr_comments`.
- **Stress-test:** (1) Dirty workspace mid-run → verify stash + restore, (2) Original branch deleted during run → verify warning + stash preserved, (3) 100 open PRs reviewer-tagged → verify no timeout (each iter has its own budget).

### self_check — `dashboard/src/lib/flows/self-check.ts:1-80+`

- **Goal:** Detect changed files since cutoff, derive a test plan via Qwen, run via headless Codex, optionally ship_via_claude_code fixes.
- **APIs / cron:** `0 3 * * *` nightly.
- **What works:** `inFlight: Promise` singleton (`self-check.ts:54-57`), hard 20-min wall-clock with AbortController that actually cancels (`self-check.ts:58-90`).
- **Broken / unfinished:** `runCodexExec` requires Codex CLI on PATH. Test-plan model output is parsed loosely; malformed JSON may produce 0 tests silently.
- **Required env:** `LAMBDA_API_KEY`/`LAMBDA_BASE_URL`/`LAMBDA_MODEL`, Codex CLI, `gh`, git workspace.
- **Stress-test:** (1) Codex hang → verify 20-min timeout fires AND aborts subprocess, (2) 1000 changed files → verify changedFiles is bounded somewhere, (3) `autoFix:true` with bad fix → verify rollback path.

### memory_audit — `dashboard/src/lib/flows/memory-audit.ts:1-80+`

- **Goal:** RSS / heap / system memory snapshot every 15 min; append to `~/.openclaw/memory-audit/history.jsonl`; alert on threshold + 1h trend leaks.
- **APIs / cron:** `*/15 * * * *`. Telegram notify only.
- **What works:** Yielding sleep instead of busy-spin for CPU sample ([D-17], `memory-audit.ts:60-66`).
- **Broken / unfinished:** `HISTORY_MAX_LINES = 5000` referenced but the truncation path isn't shown — verify rotation logic.
- **Required env:** Telegram bot (optional — alerts only fire on threshold breach).
- **Stress-test:** (1) Run 6000 ticks → verify history.jsonl rotates at 5000 lines, (2) Force RSS > threshold → verify alert step fires, (3) Disk full → verify graceful.

### sweep_tool_failures — `dashboard/src/lib/flows/sweep-tool-failures.ts:1-80+`

- **Goal:** Cluster `tool_result.ok=false` events from audit (FTS-searched); optionally rescue top clusters via ship_via_claude_code.
- **APIs / cron:** `0 */6 * * *`. `autoRescue:false` by default.
- **What works:** Cluster by tool name, sample preservation.
- **Broken / unfinished:** Only 200 audit hits scanned (`sweep-tool-failures.ts:38`); high-failure systems will miss long tail. Fails closed on no-workspace (`sweep-tool-failures.ts:78-80`).
- **Stress-test:** (1) Audit DB degraded → verify graceful 0 failures returned, (2) `autoRescue:true` with 10 clusters → verify rescue budget capped, (3) Bad tool_name JSON → verify "(unknown)" bucket.

### bug_to_fix — `dashboard/src/lib/flows/bug-to-fix.ts:1-80+`

- **Goal:** Capture a bug text → gbrain dup check → either link to dup or run ship_via_claude_code.
- **APIs / cron:** chat-only. Called from approval-bridge Telegram intents.
- **What works:** Three outcomes (`duplicate`, `punt-no-workspace`, `shipped`).
- **Broken / unfinished:** `duplicateThreshold` default 0.6 — tuning needed.
- **Required env:** gbrain CLI, Claude CLI (when shipping), workspace.
- **Stress-test:** (1) gbrain CLI missing → verify ok-flag, (2) Dup at 0.61 with threshold 0.60 → verify "duplicate" path, (3) No workspace arg → verify "punt-no-workspace" outcome captured.

### research_then_brief — `dashboard/src/lib/flows/research-then-brief.ts:1-80+`

- **Goal:** Long Qwen call → research note → gbrain put → optional notify.
- **APIs / cron:** chat-only.
- **What works:** Auto-slug with `flowSlug` for unique gbrain pages.
- **Broken / unfinished:** No truncation of research output if very long. Two LM calls per run.
- **Required env:** `LAMBDA_*`, gbrain CLI.

### ship_via_claude_code — `dashboard/src/lib/flows/ship-via-claude.ts:1-60+`

- **Goal:** Prompt → Claude Code workspace → PR.
- **APIs / cron:** chat-only.
- **What works:** Branch-name validator (`isValidBranchName`, `_base.ts:312-323`), explicit `pushRefspec` instead of `<branch>` (`_base.ts:331-333`) — defense vs `+main` refspec injection. `restoreFromShipFailure` awaits (`ship-via-claude.ts:32-52`, BUG_AUDIT #025).
- **Broken / unfinished:** No size cap on prompt; ARG_MAX considerations live in `codex-headless` not here.
- **Required env:** Claude CLI, `gh`, git workspace.
- **Stress-test:** (1) Detached HEAD → verify SHA-based restore works, (2) Push from `+main` branch name → verify rejected, (3) Pre-existing branch → verify `force` flag honored.

### ship_via_codex_use — `dashboard/src/lib/flows/ship-via-codex-use.ts:1-60+`

- **Goal:** Prompt → /codex-use runbook → Codex.app puppet → PR.
- **APIs / cron:** chat-only. Default `codexTimeoutMs` 30min.
- **What works:** Per-mode (conservative/deep) prompt routing.
- **Broken / unfinished:** Requires Codex.app GUI; can't be CI'd cleanly. peekaboo dependency.
- **Required env:** Codex.app, peekaboo binary, Automation TCC, `gh`, Claude (for review step).
- **Stress-test:** (1) Codex.app not running → verify error before screenshot, (2) Automation TCC denied → verify permission-watcher engages and either auto-allows or asks.

---

## Cross-cutting concerns

### In-process scheduler vs external cron

The scheduler is **inside the Node process** (`scheduler.ts:52`, started by `boot.ts:23`). Implications:
- **Restart kills timing.** A `launchctl kickstart -k ai.openclaw.dashboard` (which auto-deploy does hourly) loses any in-flight tick. The new process picks up via `lastRunAt` heuristics, but a flow that didn't write a start marker is just... not done.
- **Two dashboard processes on the same `~/.openclaw` dir will both tick.** Cross-process lock on automations.json prevents same-flow duplicates, but tick scheduling is uncoordinated.
- **No way to schedule sub-minute granularity** (`TICK_INTERVAL_MS = 60_000`).
- **The dashboard process is the cron host.** Memory leaks in the dashboard are scheduler leaks. `memory_audit` is a self-attestation that this is on the radar.

### Dashboard restart implications

`auto-deploy.sh` runs `launchctl kickstart -k ai.openclaw.dashboard` after every successful build (`auto-deploy.sh:275-283`). This means **every hour, the dashboard restarts** when the auto-deploy plist is active. Implications:
- Long-running flows (`ship_via_claude_code`, `ship_via_codex_use` up to 30 min, `self_check` up to 20 min) span restarts unsafely.
- Pacer worker loops (`worker.ts:192`) are reaped; if a `sending` row was in-flight, the next start sees it and writes a synthetic error.
- The permission-watcher state file survives but in-memory `handledDialogs` Set is lost; a re-prompted permission may be handled twice.
- The `app-janitor` ticks are re-anchored from `firstSeenTs` in state file.

### Lock contention

The dashboard uses many lock primitives in close proximity:
- `withFileLock(path, fn)` — in-process per-path mutex.
- `withOsFileLock(path, fn, {timeoutMs})` — cross-process O_EXCL with sidecar.
- `acquireCrossProcessLock(path)` — O_EXCL with polling, no timeout default.
- `withMutex` (automations-config private) — chained promise.

Mutex nesting is **deliberate and documented**. Examples:
- `automations-config.ts:217-228`: outer cross-process lock, inner in-process mutex.
- `pacer/worker.ts:278-296`: outer in-process queue mutex, inner OS file lock on queue.jsonl.
- `automations-config.ts:230-260`: setEntry takes OS lock → loads (which reads mtime) → mutex-runs the write.

Risks:
- `enqueueIfNew` throws `QUEUE_LOCK_TIMEOUT` after 10s contention (`queue.ts:212-245`) — callers must distinguish from sourceRef-skip.
- `withFileLock` cleans the Map only when nobody else has overwritten the entry (`file-lock.ts:42-50`); without the chained-promise fix it would leak.
- **BUG_AUDIT #033** is the only standing P1 lock bug: stale reclaim can unlink a live lock during the mtime fallback branch. Verify status.

---

## Suggested order of attack for the contractor

1. **Confirm BUG_AUDIT statuses first.** Open `BUG_AUDIT.md` and re-verify these are still open (or, if fixed, that the symptom isn't lurking): #022 (perm-watcher window-1 click), #024 (cron DOW 7), #026 (X gate cross-proc lock), #033 (stale lock reclaim), #034 (cwd-policy realpath), #043 (audit drop silent), #050 (audit IPv6 loopback). Each is annotated with `path:line`.
2. **Map the two audit stores.** `dashboard/src/lib/audit-log.ts` vs `dashboard/src/server/audit.ts`. The split is the single most confusing thing in this surface. Document which callers use which.
3. **Verify cron parser supports DOW=7.** `dashboard/src/lib/flows/cron-expr.ts` — write a 5-line test if not already present.
4. **Stress-test the pacer's reconcile-stale-sending path.** Kill the process mid-Outlook send 5 times in a row; verify the queue + sent.jsonl stay consistent and no double-sends occur.
5. **Add a flow audit row.** Today scheduler tick start/end are only `console.log`'d. A `cron.tick_start` / `cron.tick_end` audit event would unblock real observability without touching flow handlers.
6. **Find and document AutoDeployPanel.** FEATURE_AUDIT §D notes it's missing from `dashboard/src/components/settings/`. Either build it, or remove the wiring claim from the docs.
7. **Audit the chat-sessions rotation behavior.** `SESSION_MAX_LINES = 2000` — what happens at line 2001? Not visible in the 30 lines I read.
8. **Add log rotation for `~/.openclaw/logs/auto-deploy.log`** — currently unbounded.
9. **Add a "long-running flow" alarm.** A flow stuck in `inFlight` for > 1h is invisible today. Wire a memory_audit or daily_brief synthetic check.
10. **Document the dashboard plist `KeepAlive` setting.** Memory control's `restart` mode depends on it; verify and document.

---

## Key file/directory inventory (absolute paths)

State directories:
- `~/.openclaw/dashboard/automations.json`
- `~/.openclaw/dashboard/audit.sqlite`
- `~/.openclaw/dashboard/permission-state.json`
- `~/.openclaw/dashboard/deploy-status.json`
- `~/.openclaw/dashboard/channels/<channel>/queue.jsonl`
- `~/.openclaw/dashboard/channels/<channel>/sent.jsonl`
- `~/.openclaw/dashboard/channels/<channel>/pacer.json`
- `~/.openclaw/dashboard/screenshot-baselines/`
- `~/.openclaw/dashboard/self-check/`
- `~/.openclaw/dashboard/leads.sqlite` (used by pacer leads source)
- `~/.openclaw/memory-audit/history.jsonl`
- `~/.openclaw/chat-sessions/<id>.jsonl`
- `~/.openclaw/app-janitor-state.json`
- `~/.openclaw/deploy/openclaw/` (deploy clone)
- `~/.openclaw/deploy/.lock.d/` (auto-deploy single-flight lock)
- `~/.openclaw/logs/auto-deploy.log`
- `~/Library/LaunchAgents/ai.openclaw.auto-deploy.plist`
- `~/Library/LaunchAgents/ai.openclaw.dashboard.plist`

LaunchAgents:
- `ai.openclaw.auto-deploy` (StartInterval 3600s)
- `ai.openclaw.dashboard` (long-running)
- `ai.openclaw.approval-bridge` (separate process — out of scope)

Keychain (service `openclaw-dashboard`):
- `OPENCLAW_TOKEN` — route auth.
- `APPROVAL_BRIDGE_TOKEN` — bridge auth.
- `LAMBDA_API_KEY`, `LAMBDA_BASE_URL`, `LAMBDA_MODEL` — Qwen for ai-prompt, daily_brief, self_check, research_then_brief.
- `TELEGRAM_BOT_TOKEN` — notifications.
