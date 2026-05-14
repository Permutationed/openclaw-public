# li-outbound — testing

## Automated

```sh
cd dashboard
bunx tsc --noEmit         # 0 errors
bun test src              # 69 / 69 across 10 files
```

The 10 dashboard test files include 6 added or extended by this branch:

| File | Cases | What it covers |
|---|---:|---|
| `dashboard/src/lib/__tests__/safe-num.test.ts` | ~10 | `parseFiniteInt` / `parseFiniteFloat` against NaN, Infinity, empty string, floats, clamps |
| `dashboard/src/lib/__tests__/file-lock.test.ts` | ~6 | `withFileLock` mutex (in-process serialisation) + `atomicWrite` (tmp+rename) survives mid-write crashes |
| `dashboard/src/lib/__tests__/route-auth.test.ts` | ~8 | `requireRouteAuth`: Origin-allowlist accept, Origin-not-allowed 403, no-Origin + valid Bearer accept, no-Origin + bad Bearer 401 |
| `dashboard/src/lib/__tests__/codex-headless.test.ts` | ~3 | Oversize-prompt rejection, exit-code → ok mapping |
| `dashboard/src/lib/__tests__/utils.test.ts` | ~6 | Assorted utils (`fmtRelative`, `slugify`, `toMB`, etc.) |
| `dashboard/src/lib/campaigns/__tests__/targets.test.ts` | ~7 | CSV parsing: BOM, quoted commas, extra columns preserved, 5 MiB cap |
| `dashboard/src/lib/linkedin-bot/__tests__/cooldown.test.ts` | ~10 | Banner regex (weekly / captcha / checkpoint / restricted / burst), atomic-write persistence, manual-override fail-closed |
| `dashboard/src/lib/linkedin-bot/__tests__/inbox.test.ts` | ~5 | Inbox sweep parser |
| `dashboard/src/lib/linkedin-bot/__tests__/sender-lock.test.ts` | ~6 | PID lock acquisition, stale-lock takeover, signal-safe release |
| `dashboard/src/lib/flows/__tests__/cron-expr.test.ts` | ~10 | parseCron — including `*/0` rejection (BUG #18) which the consolidation fixed an auto-merge artifact in |

To run a single suite:

```sh
cd dashboard && bun test src/lib/linkedin-bot/__tests__/cooldown.test.ts
```

## Manual — first-time Chromium login

The Playwright bot uses a **persistent** profile under
`~/.openclaw/dashboard/playwright/linkedin-profile`. First-time you run
the bot on a new Mac, you have to log in once with a headed window so
the cookies / 2FA state get cached:

```sh
# From the dashboard, hit the login route (returns once Playwright reports
# success; opens a headed Chromium window during this call):
curl -H "Authorization: Bearer $OPENCLAW_TOKEN" \
     -X POST http://127.0.0.1:18790/api/linkedin/login

# Or the CLI equivalent:
cd dashboard && bun run scripts/send-linkedin.ts --login
```

After the headed session reports success, subsequent calls use the
cached profile headlessly.

## Manual — campaign upload + dry-run

1. Visit `/linkedin` in the dashboard UI (browser, same origin → no
   bearer needed).
2. Click "New campaign" → name it (e.g. `acme-q2`) → submit. A new
   campaign dir lives under
   `~/Documents/openclaw-runs/campaigns/acme-q2/`.
3. Drag a `targets.csv` onto the upload widget. Required columns: at
   minimum a `linkedin_url` column; extras are preserved verbatim.
4. Verify the parsed list shows in the UI with the correct row count.
5. Toggle "dry-run" on. Click "Start sender".
6. The drip runs through the list with no real Connect clicks. Each
   target gets logged with `dryRun: true` so a real run later treats
   them as un-sent.
7. Stop the sender. The UI's status pill should flip to `idle`.

## Manual — real connect

Same as above but **dry-run off**. Drip pacing defaults to 20 / day with
20-minute jitter; quiet hours `22-7` local. With those defaults, a 100-
target campaign takes ~5 days, so for testing override via the API:

```sh
curl -H "Authorization: Bearer $OPENCLAW_TOKEN" \
     -X POST http://127.0.0.1:18790/api/campaigns/acme-q2/sender \
     -d '{"action":"start","perDay":3,"jitterMinutes":1,"quietHoursLocal":""}'
```

That'll send 3 connects with 1-minute jitter (so within ~5 minutes you
should see each one go from `queued` → `pending`).

## Manual — cooldown trigger

1. Wait until LinkedIn surfaces a real rate-limit (or fake one — modify
   the cooldown HTML matchers temporarily).
2. The next Connect attempt's response page contains the banner.
   `cooldown.ts::detectCooldown` returns
   `{kind: "weekly_limit", until: <Date>}`.
3. Bot writes `cooldown.json` (atomic), aborts the in-flight click,
   sends a debounced Telegram alert.
4. UI's countdown pill shows hours remaining; sender refuses to start
   until you either wait or click "Manual override".

## Manual — cross-process double-send guard

```sh
# Tab 1: start the dashboard sender via the UI (or curl).
# Tab 2:
cd dashboard && bun run send:linkedin --slug acme-q2
# Expected output:
#   error: another sender holds the lock for slug=acme-q2 (pid=NNNN). exiting.
```

Stop the dashboard sender; re-run the CLI; it acquires the lock and
proceeds. Stale locks (the holder process is gone) are reaped on lock
acquisition.

## Manual — auth gate

```sh
# Without bearer, from a different origin → 401:
curl -H "Origin: http://evil.example" \
     -X POST http://127.0.0.1:18790/api/campaigns/acme-q2/sender \
     -d '{"action":"start"}'
# {"error":"origin not allowed"}

# Without bearer, no Origin → 401:
curl -X POST http://127.0.0.1:18790/api/campaigns/acme-q2/sender \
     -d '{"action":"start"}'
# {"error":"auth required (Origin or bearer token)"}

# With valid bearer → 200:
curl -H "Authorization: Bearer $OPENCLAW_TOKEN" \
     -X POST http://127.0.0.1:18790/api/campaigns/acme-q2/sender \
     -d '{"action":"status"}'
```
