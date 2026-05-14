# li-outbound — workflows

End-to-end flows from operator to LinkedIn and back.

## Flow A — first-time setup

1. Operator deploys the dashboard on a new Mac mini.
2. Visits `/linkedin`. UI shows "LinkedIn login required".
3. Operator clicks "Log in" — the dashboard spawns a **headed**
   Chromium window via Playwright, navigated to LinkedIn's login.
4. Operator enters credentials + 2FA in the headed window. Playwright
   detects the post-login state and writes a success notification.
5. Cookies / storage state persist under
   `~/.openclaw/dashboard/playwright/linkedin-profile`. Subsequent runs
   re-use this profile headlessly.

## Flow B — campaign creation + targets upload

1. Operator creates a campaign in the UI: `acme-q2`.
2. Backend creates `~/Documents/openclaw-runs/campaigns/acme-q2/` with
   an empty `targets.csv`, a `sent.jsonl`, and a `cooldown.json`.
3. Operator drags `targets.csv` onto the upload widget.
4. Frontend POSTs multipart to `/api/campaigns/acme-q2/targets/upload`
   (5 MiB cap). Server parses with `parseTargetsCsv`:
   - BOM-tolerant.
   - Quoted commas honoured.
   - Extra columns preserved verbatim (so the operator can include
     `note`, `tag`, etc., without losing them).
5. Server writes the new file under `withFileLock` so a concurrent
   upload to the same slug doesn't half-write.
6. UI re-fetches and shows the row count.

## Flow C — drip start

1. Operator clicks "Start sender" with `dryRun: false`, default config
   (20/day, 20-min jitter, quiet 22-7).
2. Frontend POSTs `/api/campaigns/acme-q2/sender` with `{action:
   "start"}` plus the selected config.
3. Server:
   - Calls `acquireSenderLock("acme-q2")` — a per-slug PID lock
     (`~/Documents/openclaw-runs/campaigns/acme-q2/sender.pid`).
   - If a stale lock from a dead process exists, it's reaped.
   - If a live lock exists from another process (CLI / second tab),
     refuses with `409 sender already running`.
   - Reads `cooldown.json` — if active, refuses with `409 cooldown
     active until <ts>`.
   - Loads targets.csv into the in-memory queue, filtering out anything
     in `sent.jsonl` (with `includeDryRun:false` so dry-run drafts are
     ignored).
   - Inserts a `SenderEntry` into `REGISTRY[acme-q2]`, schedules the
     first tick.
4. Each tick:
   - Picks the next un-sent target.
   - Spawns Playwright headlessly with the persistent profile.
   - Navigates to the target URL, runs `connectTo(target)`.
   - Logs the result to `sent.jsonl` (atomic append).
   - Schedules the next tick with jitter.

## Flow D — single connect inside a tick

`connect-pw.ts::connectTo`:

1. Page loads. Wait for `Connect` button selector.
2. If the "Connect" button is in the top-line CTAs, click it. Otherwise
   click `More` and look in the dropdown — LinkedIn moves Connect there
   for non-direct connections.
3. Modal opens. Decide between `Add a note` and `Send without a note`
   based on config (default: send without).
4. Click `Send`.
5. Re-query the page for `Pending` to confirm the click landed.
6. Return `{ok: true, kind: "sent" | "already_pending" | "skipped",
   detail: "..."}`.

If at any step the AbortSignal (from `Stop sender`) fires, the function
exits early without clicking `Send`.

## Flow E — cooldown detection mid-run

1. Tick N's `connectTo` returns. Playwright's response page contains
   the LinkedIn rate-limit banner.
2. `cooldown.ts::detectCooldown(html)` matches the regex and returns
   `{kind: "weekly_limit", until: <Date>}`.
3. The bot writes `cooldown.json` atomically (tmp+rename).
4. Calls `notifyCooldown` which sends a debounced Telegram alert
   ("⛔ LinkedIn weekly limit reached for acme-q2 — paused until
   <ts>").
5. Aborts the sender entry (`stopDrip(slug)`).
6. UI polls `/api/linkedin/cooldown` and renders a countdown chip.
7. Operator can either wait or click "Manual override" — the override
   sets `cooldown.json` to a 0-duration override; the sender allows a
   restart.

## Flow F — operator stop

1. Operator clicks "Stop sender" in the UI.
2. Frontend POSTs `/api/campaigns/acme-q2/sender` with `{action: "stop"}`.
3. Server calls `stopDrip("acme-q2")`:
   - Sets `e.status.state = "stopping"`.
   - Calls `e.abort.abort()` — propagates through to the in-flight
     Playwright click.
   - Clears `e.loopHandle` (the next-tick `setTimeout`).
   - In `setImmediate`: sets state to `idle`, releases the sender lock,
     **deletes the REGISTRY entry** (memory-audit fix).

## Flow G — Telegram alert kinds

| Kind | Triggered by | Debounce |
|---|---|---|
| `login_required` | Playwright detects a logged-out state mid-run | 1 h |
| `cooldown_weekly_limit` | LinkedIn weekly-limit banner | per-trigger |
| `cooldown_captcha` | Challenge page detected | per-trigger |
| `cooldown_checkpoint` | "We've restricted your account" | per-trigger |
| `campaign_done` | Sender drained the queue normally | 1× per campaign |
| `login_succeeded` | Headed login flow completed | 1× per session |

Each alert payload tail-reads the last 256 KiB of the audit log so the
operator has context on the last few connect attempts.

## Flow H — CLI mode (no dashboard)

1. Operator: `bun run send:linkedin --slug acme-q2 --per-day 5
   --quiet-hours-local 22-7`.
2. Script runs through the same gates: cooldown check, sender lock,
   targets load.
3. SIGTERM / SIGINT releases the lock and aborts the in-flight click
   gracefully (`signal.addEventListener("abort", ...)`).
4. Useful for cron-style scheduled sends without keeping a dashboard
   tab open.
