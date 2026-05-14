# LinkedIn Features — Handoff

> **Audience:** Contractor with no prior context. Use this to (1) run things locally, (2) reproduce failures, (3) locate root causes, (4) stress-test. Code paths cited are on `origin/main` of `belo-horizonte-v5`.

---

## TL;DR (what works, what doesn't)

1. **The `/linkedin` page is a placeholder.** `dashboard/src/app/linkedin/page.tsx:1-7` renders `LinkedInPageClient` which deliberately shows "LinkedIn surfaces are passive in this run. No LinkedIn API, browser, scrape, login, invite, DM, withdraw, or profile request is started from this page mount." See `dashboard/src/components/channels/LinkedInPageClient.tsx:8-45`. All real LinkedIn UI (`StartCampaignTab`, `CurrentOutgoingTab`, `DMsTab`, `AutoWithdrawDrawer`, `LinkedInSessionPanel`, `LinkedInPollersPanel`) exists but is **not imported anywhere on the page**. This is the #1 reason "LinkedIn does not work" — there is no UI surface to invoke anything.
2. **The backend is fully wired but blocked behind a manual Playwright login.** All API routes, flows, pollers, and Playwright scripts exist (`dashboard/src/lib/linkedin-bot/*`, `dashboard/src/app/api/linkedin/*`, three flows in `registry.ts:205-225`). They all share the persistent Chromium profile at `~/.openclaw/dashboard/playwright/linkedin-profile/`. If that profile has no `li_at` cookie, every poller / sender / DM / post returns "not logged in" via the `/login|/uas|/authwall` redirect check (see `playwright-driver.ts:243-268`, `acceptance.ts:307-310`, `inbox.ts:50-53`, `post.ts:162-168`).
3. **Manual login is gated by a UI panel that is not on the page.** `LinkedInSessionPanel` (`dashboard/src/components/LinkedInSessionPanel.tsx`) drives `POST /api/linkedin/login {action:"start"}` which opens a headed Chromium against `linkedin.com/login` and polls for `/feed`. The route works. The button to fire it is unmounted. Until somebody re-mounts the panel OR you curl the route directly, login cannot be initiated from the dashboard.
4. **`linkedin_acceptance`, `linkedin_replies`, `linkedin_auto_withdraw` flows are registered** in `dashboard/src/lib/flows/registry.ts:205-225` with sensible cron defaults (`*/30 * * * *`, `0 */2 * * *`, `0 */6 * * *`). Their *manual trigger* endpoints `POST /api/flows/linkedin_acceptance` etc. work. Without a logged-in profile they immediately return `ok:false note:"not logged in"`.
5. **Lots of bug-audit items still open against the LinkedIn surface** (see `BUG_AUDIT.md` entries #007, #014, #030, #060, #061, #062, #080) — none are blockers to "make it run", but several are real correctness issues the contractor should stress-test for (especially #030 withdraw safeguards using never-populated fields, and #080 hidden-button clicks).

---

## Sub-features

### 1. Manual LinkedIn login (Playwright headed)

**Goal.** Populate `~/.openclaw/dashboard/playwright/linkedin-profile/` with a `li_at` session cookie so every downstream poller / scraper / sender can reuse it headlessly. This is the one human-in-the-loop step.

**Files.**
- Entry: `dashboard/src/lib/linkedin-bot/login.ts:48` (`startLogin`)
- Driver: `dashboard/src/lib/linkedin-bot/playwright-driver.ts:118` (`acquireContext`) — manages the persistent context, the cross-process profile lock at `~/.openclaw/dashboard/playwright/linkedin-profile/.openclaw-profile.lock` (`playwright-driver.ts:13`), and the headed/headless switch.
- Cookie probe: `playwright-driver.ts:243` (`checkLoggedIn`) — navigates to `linkedin.com/feed`, checks for `/login|/uas|/checkpoint|/authwall` redirects.
- UI (unmounted): `dashboard/src/components/LinkedInSessionPanel.tsx:22-156`.

**API routes.**
- `GET /api/linkedin/login` → returns `{state, startedAt, loggedIn, ...}` (`app/api/linkedin/login/route.ts:9-18`)
- `GET /api/linkedin/login?refresh=1` → forces a `checkLoggedIn` probe.
- `POST /api/linkedin/login {action:"start"}` → launches headed Chromium, polls for `/feed` for up to `LOGIN_TIMEOUT_MS = 30 * 60 * 1000` (`login.ts:5`).
- `POST /api/linkedin/login {action:"logout"}` → `closeContext(true)`; cookies persist on disk.
- `POST /api/linkedin/login {action:"refresh"}` → same as the GET refresh.

**What works.**
- The login state machine has 4 states (`idle | awaiting | logged_in | failed`) and survives Chromium-window-closed-after-success via the `hasLinkedInSessionCookie` 3-second grace window (`login.ts:141-160`). This was BUG-A-38.
- Profile dir is OS-locked across processes via `.openclaw-profile.lock` (`playwright-driver.ts:56-82`, `ProfileLockedError` is JSON-serializable).
- `checkLoggedIn` will redirect-detect `/checkpoint` (2FA challenge) and surface a `reason` string.

**What's broken / unfinished.**
- **No UI entry point.** `LinkedInSessionPanel.tsx` is not imported by any page. Grep confirms: only `LinkedInSessionPanel.tsx` itself contains the symbol. Contractor must (a) curl the route, or (b) re-mount the panel on `/linkedin` or settings.
- **Stealth plugin caveat:** `playwright-driver.ts:5-9` imports `playwright-extra` + `puppeteer-extra-plugin-stealth`. the operator has noted in the past that LinkedIn sometimes still serves an `/authwall` even with stealth on a freshly-launched profile — re-running login resolves this. No code fix exists.
- **Login timeout of 30 min is generous** but if LinkedIn drops an SMS / email code mid-flow, the user must complete it before the 30 min cap. Failure path: `login.ts:175-188` notifies Telegram with `kind:"login_timeout"`.

**Required env / secrets / Playwright profile state.**
- No env required for login itself.
- Playwright must be installed (`bun install` in `dashboard/` installs `playwright` + `playwright-extra` per `package.json`).
- The Chromium binary must be downloadable — on a fresh box this is the first Playwright launch and may take ~30s to download.
- Profile dir: `~/.openclaw/dashboard/playwright/linkedin-profile/`. the operator's working machine has this seeded. A fresh contractor box will start empty.

**How to run it locally.**
```bash
# 1. Start the dashboard
cd dashboard
bun install
bun run dev            # binds 127.0.0.1:18790
# In dev with OPENCLAW_LOCAL_TRUSTED=true (default for `bun run dev`),
# the cookie is auto-issued.

# 2. Trigger login (a Chromium window will pop up):
curl -sS -X POST http://127.0.0.1:18790/api/linkedin/login \
  -H 'content-type: application/json' \
  -d '{"action":"start"}'

# 3. Manually sign in to LinkedIn in the window that appears.
#    Once redirected to /feed, the route auto-detects success.

# 4. Verify:
curl -sS 'http://127.0.0.1:18790/api/linkedin/login?refresh=1' | jq .
# Expect: { "state": "logged_in", "loggedIn": true, ... }
```

**Stress-test scenarios.**
1. Close the Chromium window *between* a successful sign-in and the `/feed` URL settling — the 3 s cookie grace should still flip `state` to `logged_in` (BUG-A-38 regression).
2. Start login twice in quick succession (two POSTs within 100 ms). Second call should observe `activeLogin` and return current status without spawning a second context (`login.ts:48-50`).
3. Hold `closeContext(false)` while a drip sweep is in flight (refs > 0). `startLogin` must surface "Stop the drip + inbox sweep first" (`login.ts:81-91`).
4. Kill the Node process mid-login. On restart, the cross-process profile lock should be auto-released by the unlink-on-close handler (`playwright-driver.ts:163-167`).
5. Pre-create `~/.openclaw/dashboard/playwright/linkedin-profile/.openclaw-profile.lock` with PID `1` (init). Verify `ProfileLockedError` surfaces with that pid in the JSON response (`playwright-driver.ts:74-81`).

**Open questions for the operator.**
- Should `LinkedInSessionPanel` be re-mounted on `/linkedin`, on `/settings`, or both? It used to live somewhere — git history will show but I didn't pull it.
- Is the 30-min timeout deliberate? For 2FA-via-SMS-only users this can be tight.

---

### 2. Acceptance poller (`linkedin_acceptance` flow)

**Goal.** Every 30 min, scrape `linkedin.com/mynetwork/invitation-manager/sent/` and reconcile each previously-pending invite to either `accepted` or `still pending`. Stamps both the per-campaign CSV (`<slug>/targets.csv`) and the global `~/.openclaw/dashboard/linkedin/acceptance-state.json`. Accepted invites accumulate in `pendingDigest` for the daily digest at 18:00 local.

**Files.**
- Core: `dashboard/src/lib/linkedin-bot/acceptance.ts:210` (`pollAcceptance`); digest at `:624` (`sendAcceptanceDigest`).
- Flow wrapper: `dashboard/src/lib/flows/linkedin-acceptance.ts:10` (`linkedinAcceptanceFlow`).
- Registry: `dashboard/src/lib/flows/registry.ts:205-211` (`defaultCron: "*/30 * * * *"`).
- CLI poller: `dashboard/scripts/poll-acceptance.ts` — equivalent stand-alone runner with `--interval`, `--digest-at`, `--once`, `--no-digest`.
- Shell driver: `dashboard/scripts/start-pollers.sh:94` starts it with `--interval 30 --digest-at 18:00`, PID file under `~/.openclaw/dashboard/poller-pids/`.

**API routes / commands / cron.**
- `GET /api/linkedin/acceptance` → counts + lastPollAt (`route.ts:14-20`).
- `GET /api/linkedin/acceptance?include=perTarget` → full perTarget map.
- `POST /api/linkedin/acceptance {action:"poll"}` → run a poll now. Returns 502 on `ok:false`.
- `POST /api/linkedin/acceptance {action:"digest"}` → flush pending digest to Telegram.
- `POST /api/flows/linkedin_acceptance` → same as the poll action via the generic flow trigger.
- Cron: in-process scheduler (`dashboard/src/lib/flows/scheduler.ts`), gated by `~/.openclaw/dashboard/automations.json`.

**What works.**
- URL canonicalization (`canonicalizeProfileUrl`, `acceptance.ts:61-88`) collapses trailing slashes, locale subdomains, query strings — comprehensive unit-tested fix for BUG-A-13.
- Blank-scrape refusal (BUG-A-1, `acceptance.ts:376-385`) — zero anchors with non-empty pending state is treated as a scrape failure, not "all accepted".
- Partial-scrape refusal (BUG_AUDIT #032, `acceptance.ts:481-487`) — if the scroll cap is reached without N=3 consecutive empty passes, pending → accepted transitions are blocked.
- Filelock-guarded digest flush in 3 phases (BUG-A-2, `acceptance.ts:629-700`) so a slow Telegram socket doesn't freeze `pollAcceptance`/`setWithdrawn`.
- Tests under `dashboard/src/lib/linkedin-bot/__tests__/`: `acceptance-partial-scrape.test.ts`, `acceptance-response.test.ts`, `acceptance-route.test.ts`, `acceptance-withdraw.test.ts`. Run with `bun run test`.

**What's broken / unfinished.**
- **Will not run without login.** `acceptance.ts:307-310` — if `/login|/uas|/authwall` appears in the URL, `scrapeNote = "not logged in"` and the route returns 502.
- **No UI surface to view `perTarget`.** `CurrentOutgoingTab.tsx` exists (`dashboard/src/components/channels/linkedin/CurrentOutgoingTab.tsx`) and would render this data, but it is never mounted (see TL;DR #1).
- **BUG_AUDIT #030 (P1):** Auto-withdraw rules accept `requireNoProfileActivityDays` and `requireNoProfileViewedYou`, but `acceptance.ts:15-28,184-194,458-466` (writers) never populate `lastActivityAt`/`viewedYouAt` — enabling those safeguards is *unsafe*.
- **BUG_AUDIT #060 (P2):** `CurrentOutgoingTab.reload` has no abort/seq guard — but again, the tab isn't mounted, so this manifests only if you re-wire the UI.

**Required env / secrets / Playwright profile state.**
- Logged-in `linkedin-profile/`.
- For Telegram digest delivery: `TELEGRAM_BOT_TOKEN` in Keychain (`security find-generic-password -s openclaw-dashboard -a TELEGRAM_BOT_TOKEN -w`) **and** a chat id resolved by `notify.ts:250-262` — either `OPENCLAW_NOTIFY_CHAT_ID` env or `~/.openclaw/openclaw.json` `notifications.chatId`.
- Authentication for API: `OPENCLAW_LOCAL_TRUSTED=true` (auto in `bun run dev`) **or** a valid session cookie / bearer token.

**How to run it locally.**
```bash
# After /api/linkedin/login is logged_in:

# Manual single poll via the API:
curl -sS -X POST http://127.0.0.1:18790/api/linkedin/acceptance \
  -H 'content-type: application/json' \
  -d '{"action":"poll"}' | jq .

# Or via the generic flow trigger:
curl -sS -X POST http://127.0.0.1:18790/api/flows/linkedin_acceptance \
  -H 'content-type: application/json' -d '{}' | jq .

# Or the CLI runner (runs forever; --once for single shot):
bun scripts/poll-acceptance.ts --interval 30 --digest-at 18:00 --once

# View state:
curl -sS 'http://127.0.0.1:18790/api/linkedin/acceptance?include=perTarget' | jq .
```

**Stress-test scenarios.**
1. **Empty scrape with prior pending.** Seed `acceptance-state.json` with 5 `pending` rows. Stub Playwright to return zero anchors (or simulate by overlaying the `/in/` selector with a fake page). Verify the route returns `ok:false note:"blank-scrape: ..."` (`acceptance.ts:382`).
2. **Partial scrape.** Seed 50+ pending invites; the MAX_SCROLLS cap is 80 and REQUIRED_EMPTY_PASSES is 3 (`acceptance.ts:328-329`). Force the scrape to hit the cap and verify no pending → accepted flips occur.
3. **Concurrent poll + setWithdrawn.** Fire `POST /api/linkedin/acceptance {action:"poll"}` and `POST /api/linkedin/withdraw` in parallel. The STATE_FILE lock at `acceptance.ts:441` must serialize them.
4. **Slow Telegram digest.** Stub `notify` to wait 30 s. A second `POST /api/linkedin/acceptance {action:"poll"}` started while digest is in flight should NOT be blocked (phases-2-outside-lock invariant from BUG-A-2).
5. **CSV diverged from state.** Hand-edit `<slug>/targets.csv` to have a non-canonical URL (`https://uk.linkedin.com/in/foo/?utm=x`). Poll. Verify `stampRow`'s canonicalize-both-sides path (`acceptance.ts:844-857`, BUG-A-3) finds and updates the row.

**Open questions for the operator.**
- Is the in-process scheduler actually scheduling `linkedin_acceptance` in production, or is the CLI `scripts/start-pollers.sh` the canonical path? Both code paths exist and call the same `pollAcceptance()` (single source of truth, good) — but the operator should confirm which runs in his real environment.

---

### 3. Replies poller (`linkedin_replies` flow)

**Goal.** Every 2 h (cron default) sweep `linkedin.com/messaging/`, identify *unread* threads whose sender token-matches a known campaign target, and fire one Telegram alert per new thread. Idempotent — alerted threads stamp `alertedAt`.

**Files.**
- Sweep: `dashboard/src/lib/linkedin-bot/inbox.ts:32` (`sweepInbox`).
- Reconcile + alert: `dashboard/src/lib/linkedin-bot/replies.ts:57` (`pollReplies`).
- Token matching: `replies.ts:272` (`matchSenderToCampaign`) — Jaccard-style overlap on 2+ char Unicode tokens, threshold 0.85, tie-breaker refuses to guess.
- Flow wrapper: `dashboard/src/lib/flows/linkedin-replies.ts:9` (`linkedinRepliesFlow`).
- CLI: `dashboard/scripts/poll-replies.ts` (started by `start-pollers.sh:95` with `--interval 10`).
- State file: `~/.openclaw/dashboard/linkedin/replies-state.json`.

**API routes / commands / cron.**
- `GET /api/linkedin/replies` → counts (`route.ts:9-25`).
- `POST /api/linkedin/replies` → run a sweep now (`route.ts:27-37`). Returns 502 on `ok:false`.
- `POST /api/flows/linkedin_replies` → same.
- Cron default: `0 */2 * * *` (`registry.ts:216`).

**What works.**
- Three-phase locking (BUG-A-5) so a Telegram outage doesn't lose alerts (`replies.ts:91-214`).
- Retry-on-no-`alertedAt` path (BUG-A-32) so a failed-then-recovered notify still fires (`replies.ts:104-116`).
- Unicode-aware token splitting (BUG-A-53, `replies.ts:319-333`) — CJK / Cyrillic / Arabic senders are no longer silently dropped.
- Re-scoring on every sweep (BUG-A-46, `replies.ts:122-135`) so a sender that was originally unmatched gets attributed when a new campaign is uploaded.
- Inbox-scrape page-has-unread-marker sanity probe (BUG-A-6, `inbox.ts:65-108`) to refuse persisting `unread:false` when the page actually has unread markers somewhere.

**What's broken / unfinished.**
- **Will not run without login** (`inbox.ts:50-53`).
- **Match threshold 0.85 may miss legitimate matches** when LinkedIn displays "First L." (last-name initial). No code change pending.
- **No UI to view inbox state.** `DMsTab.tsx` exists (`components/channels/linkedin/DMsTab.tsx`) but is unmounted.

**Required env / secrets / Playwright profile state.**
- Logged-in `linkedin-profile/`.
- Telegram credentials per acceptance section.
- For the campaign matching to work, at least one campaign must exist with a `targets.csv` populated (see `dashboard/src/lib/campaigns/list.ts`, `targets.ts`).

**How to run it locally.**
```bash
curl -sS -X POST http://127.0.0.1:18790/api/linkedin/replies | jq .
# Or:
bun scripts/poll-replies.ts --interval 10
```

**Stress-test scenarios.**
1. Send yourself an unread DM from a known-campaign-target account. Verify exactly one Telegram alert fires; subsequent polls produce zero.
2. Block Telegram (`OPENCLAW_NOTIFY_CHAT_ID=`); poll; verify `pendingAlerts` is queued but state has no `alertedAt`. Unblock Telegram; next poll should retry that thread (BUG-A-32).
3. Create two campaigns with overlapping target names ("John Smith" in both). Verify `matchSenderToCampaign` refuses to attribute (logs warning, returns undefined) per BUG-A-4 (`replies.ts:294-303`).
4. Force the inbox scrape to return `pageHasUnreadMarker:true` with every row `unread:false` (re-skin simulation). Verify the sweep refuses to persist (`inbox.ts` follow-on; verify behavior on `replies.ts`).
5. Send a DM from a Cyrillic-name sender ("Иван Петров"). Confirm token match still fires.

**Open questions for the operator.**
- Is the 10-min CLI interval (`start-pollers.sh:95`) deliberate vs. the 2-h cron default in `registry.ts`? They conflict; pick one.

---

### 4. Send-message (DM) / Send-post

**Goal.** Two one-off Playwright actions: send a DM to a profile URL, or publish a feed post.

**Files.**
- DM lib: `dashboard/src/lib/linkedin-bot/dm.ts` (`sendLinkedInDm`, `validateDmInput`).
- Post lib: `dashboard/src/lib/linkedin-bot/post.ts:134` (`postLinkedInUpdate`, `validatePostInput`).
- Post-delete lib: `dashboard/src/lib/linkedin-bot/post-delete.ts`.
- DM route: `dashboard/src/app/api/linkedin/dm/route.ts:22-87`.
- Post route: `dashboard/src/app/api/linkedin/post/route.ts:21-86`.
- Post-delete route: `dashboard/src/app/api/linkedin/post-delete/route.ts`.
- Selectors: `dashboard/src/lib/linkedin-bot/linkedin-selectors.ts` (`LI_DM_SELECTORS`, `LI_POST_SELECTORS`, `LI_DM_TEXT_MAX`, `LI_POST_TEXT_MAX`).
- Composer UI (unmounted): `dashboard/src/components/linkedin/PostCompose.tsx`.

**API routes / commands / cron.**
- `POST /api/linkedin/dm` body `{profileUrl, text}` (route caps body at 16 KiB, see BUG_AUDIT #007 fix at `route.ts:15`).
- `POST /api/linkedin/post` body `{text, mediaUrls?}` — `mediaUrls` is *ignored in v1* (`post.ts:139-145` logs a warning and proceeds text-only).
- `POST /api/linkedin/post-delete` (look at route for shape).

**What works.**
- Input validation at route boundary (rejects non-`linkedin.com/in/<vanity>` URLs, enforces `LI_DM_TEXT_MAX` / `LI_POST_TEXT_MAX` before driving Playwright).
- Failure-screenshot dump under `~/.openclaw/dashboard/playwright/li-failures/` on each non-OK step (`dm.ts:55-74`, `post.ts:78-97`).
- Post-success URL resolution prefers the toast's link, with a feed-scrape fallback gated on text-prefix match — guards against returning a stale prior post's URL (`post.ts:247-272`).
- Audit append is best-effort and won't turn a successful side effect into a failed HTTP response (`route.ts:55-75` for both routes; BUG_AUDIT #013).
- Grapheme-aware slice for emoji-at-boundary (BUG-A-23, `post.ts:22-38`).

**What's broken / unfinished.**
- **No UI for DM send.** The `PostCompose.tsx` component exists but is unmounted.
- **`mediaUrls` is a stub** — passing them prints `[linkedin-bot/post] mediaUrls ignored in v1`. No image / video posts.
- **Will not run without login** (`post.ts:162-168`, `dm.ts` similarly).
- DM selectors live in `linkedin-selectors.ts` and are subject to LinkedIn re-skins — no recent re-skin handling beyond what's already there.

**Required env / secrets / Playwright profile state.**
- Logged-in `linkedin-profile/`.

**How to run it locally.**
```bash
# DM (NOTE: this WILL send a real LinkedIn message)
curl -sS -X POST http://127.0.0.1:18790/api/linkedin/dm \
  -H 'content-type: application/json' \
  -d '{"profileUrl":"https://www.linkedin.com/in/joshua-test/","text":"hello"}' | jq .

# Post (NOTE: this WILL publish a real LinkedIn post)
curl -sS -X POST http://127.0.0.1:18790/api/linkedin/post \
  -H 'content-type: application/json' \
  -d '{"text":"smoke test from openclaw"}' | jq .
```

**Stress-test scenarios.**
1. POST a 500 MB body to `/api/linkedin/dm` — must reject with 413 *before* parsing (BUG_AUDIT #007, `MAX_DM_BODY = 16 * 1024` at `route.ts:15`).
2. Send a DM > `LI_DM_TEXT_MAX` — verify 400 with `text too long`.
3. Post a 3-emoji string right at the 3000-char cap — verify the grapheme-aware slice doesn't split a surrogate pair (BUG-A-23 regression).
4. POST a `/api/linkedin/post` with `mediaUrls:["https://example.com/img.png"]` — verify warning log and text-only post (i.e. media is dropped silently).
5. Force the toast scrape to fail (override selectors). Verify the feed fallback only returns a URL when the post's first-120-char fragment is found.

**Open questions for the operator.**
- Is `mediaUrls` ever going to be implemented, or should the route 400 instead of silently dropping?
- Is the post-delete route in use? It's not on `/linkedin`.

---

### 5. Sender-lock + drip sender (`scripts/send-linkedin.ts`)

**Goal.** Long-running connection-request drip / burst against a single campaign slug. Reads `<slug>/targets.csv`, pages through pending rows, calls `runLinkedInConnectPw` per target, throttles per perDay or burstTotal/window, respects cooldown + login gates.

**Files.**
- Runner: `dashboard/src/lib/linkedin-bot/runner.ts` (the core `runOnce` / `runLoop` exports; `loadSentSet` reused by the CLI; pace math in `dashboard/src/lib/pacer/burst.ts`).
- Sender state: `dashboard/src/lib/linkedin-bot/sender-state.ts` — `~/.openclaw/dashboard/linkedin/sender.json` snapshots per slug.
- Sender lock: `dashboard/src/lib/linkedin-bot/sender-lock.ts:22-73` — per-campaign `sender.pid` file (PID-aware, cross-process), plus `sender.pending.lock` (BUG-A-43) to close the spawn-race window.
- Spawn glue: `dashboard/src/lib/linkedin-bot/sender-process.ts:69-149` (`startDetachedSender`) — claims pending lock BEFORE `spawn()`, propagates `OPENCLAW_PENDING_PARENT_PID` to the child for self-confirmation.
- Connect-Playwright: `dashboard/src/lib/linkedin-bot/connect-pw.ts:54` (`runLinkedInConnectPw`).
- CLI: `dashboard/scripts/send-linkedin.ts` (full flag list at the file header `:1-25`).
- Route: `dashboard/src/app/api/linkedin/campaigns/[slug]/sender/route.ts` (start/stop/status).
- UI (unmounted): `dashboard/src/components/channels/linkedin/StartCampaignTab.tsx`.

**API routes / commands / cron.**
- `GET /api/linkedin/campaigns` → all campaigns.
- `GET /api/linkedin/campaigns/[slug]/sender` → status snapshot.
- `POST /api/linkedin/campaigns/[slug]/sender` with `{action:"start", perDay, jitterMinutes, quietHoursLocal, paceMode, burstTotal, burstWindowMinutes, dryRun, connectOnly}` → spawn detached child.
- `POST /api/linkedin/campaigns/[slug]/sender` with `{action:"stop"}` → SIGTERM the PID in `sender.pid`.
- No cron — this is operator-driven.

**What works.**
- PID-lock + pending-lock with unique 16-hex-byte owner token (BUG-A-43 + C#9, `sender-lock.ts:133-178`) — two near-simultaneous POSTs cannot double-spawn.
- Stop-detached `stopDetachedSender` is liveness-checked (`sender-process.ts:151-156`).
- Dry-run rows still burn the target (BUG-A-14/A-36, `runner.ts` `loadSentSet` invariant).

**What's broken / unfinished.**
- **Will not run without login** (`runner.ts` defers to `refreshLoginStatus`).
- **BUG_AUDIT #014:** `StartCampaignTab.tsx` Refresh button bypasses the `useAbortablePoll` seq guard (still open).
- **No UI to start a campaign** — `StartCampaignTab` is unmounted.
- **`linkedin_auto_withdraw` flow can no-op silently** when its rule conditions reference fields the writers never populate — BUG_AUDIT #030.
- **BUG_AUDIT #080:** `connect-pw.ts:458-466,539-552,589-607` row-level helpers can click *hidden* row buttons (use `count() > 0` not visibility) — withdraw failures or timeouts.

**Required env / secrets / Playwright profile state.**
- Logged-in `linkedin-profile/`.
- `BUN_BIN` / `OPENCLAW_DASHBOARD_ROOT` / `OPENCLAW_SCRIPTS_DIR` / `OPENCLAW_LINKEDIN_SENDER_SCRIPT` are read by `sender-process.ts:42-67` to locate the CLI script in a detached child. Defaults work in a checked-out repo.
- `<slug>/targets.csv` under `campaignDir(slug)` — see `dashboard/src/lib/campaigns/targets.ts:campaignDir` for the exact path (typically `~/Documents/openclaw-runs/campaigns/<slug>/`).

**How to run it locally.**
```bash
# Create a campaign (you may need to import a CSV first — check
# /api/channels/[channel]/source/import or the components/channels/linkedin
# directory for the create flow). For a smoke test, hand-create:
mkdir -p ~/Documents/openclaw-runs/campaigns/smoke
cat > ~/Documents/openclaw-runs/campaigns/smoke/targets.csv <<EOF
name,profile_url,email,status
the operator Test,https://www.linkedin.com/in/joshua-test/,,pending
EOF

# Then start a dry-run drip:
bun scripts/send-linkedin.ts \
  --slug smoke --per-day 4 --jitter 0 --quiet-hours 22-7 \
  --dry-run --once

# Or via the API (with login working):
curl -sS -X POST http://127.0.0.1:18790/api/linkedin/campaigns/smoke/sender \
  -H 'content-type: application/json' \
  -d '{"action":"start","perDay":4,"jitterMinutes":0,"quietHoursLocal":"22-7","dryRun":true,"connectOnly":false,"paceMode":"drip","burstTotal":0,"burstWindowMinutes":0}' | jq .

# Stop:
curl -sS -X POST http://127.0.0.1:18790/api/linkedin/campaigns/smoke/sender \
  -H 'content-type: application/json' -d '{"action":"stop"}' | jq .
```

**Stress-test scenarios.**
1. Fire 5 parallel `start` POSTs for the same slug within 10 ms. Exactly one child must spawn; the rest return 409-ish "pending_spawn" or "lock_held" (`sender-process.ts:88-96`).
2. `kill -9` the child mid-run. After 30 s `PENDING_LOCK_STALE_MS` (`sender-lock.ts:43`), a new start must succeed. Before that, it must be refused.
3. Run with `--dry-run` then immediately a real run. Verify dry-run rows are still in the "sent" set and not re-targeted (BUG-A-14/A-36 invariant — `runner-dryrun-lock.test.ts`).
4. Trigger a cooldown via `/api/linkedin/cooldown` POST during a sweep — the sweep must self-terminate at the next tick (`evaluateCooldown` gate in `runner.ts`).
5. Burst mode: `--burst 4 --window 30`. Verify `computeBurstDelayMs` (`pacer/burst.ts`) spreads exactly 4 sends across 30 min with randomization.

**Open questions for the operator.**
- The CLI and API both call the same primitives — is the CLI the canonical entrypoint (for long-running) and the API just for short-lived starts? Or do they fight?

---

### 6. LinkedIn UI page (`/linkedin`)

**Goal.** (Intended.) Operator's home for: see current outgoing, send DMs, monitor pollers, manage auto-withdraw rules, view session status.

**Files.**
- Page: `dashboard/src/app/linkedin/page.tsx:1-7`.
- Mounted client: `dashboard/src/components/channels/LinkedInPageClient.tsx:1-46`.
- Tabs nav: `dashboard/src/components/channels/linkedin/LinkedInTabsNav.tsx`.
- **Unmounted real components** (all exist on disk, none imported by the page):
  - `dashboard/src/components/channels/linkedin/StartCampaignTab.tsx` (Start Campaign)
  - `dashboard/src/components/channels/linkedin/CurrentOutgoingTab.tsx` (Current Outgoing)
  - `dashboard/src/components/channels/linkedin/DMsTab.tsx` (DMs)
  - `dashboard/src/components/channels/linkedin/AutoWithdrawDrawer.tsx`
  - `dashboard/src/components/channels/linkedin/InviteCard.tsx`
  - `dashboard/src/components/LinkedInSessionPanel.tsx`
  - `dashboard/src/components/LinkedInPollersPanel.tsx`
  - `dashboard/src/components/linkedin/{PostCompose,DailyQuotaBadge,ConnectionQueue,ConnectionRequestRow,ThreadList,ThreadRow,Avatar,LinkedInHeaderActions}.tsx`

**API routes / commands / cron.**
- Every route under `dashboard/src/app/api/linkedin/*` — see the per-sub-feature sections.

**What works.**
- The page mounts, tabs render, and clicking tabs flips state — but every panel content is the same placeholder text (`LinkedInPageClient.tsx:24-45`).
- Tests for the unmounted components exist: `dashboard/src/tests/linkedin-current-outgoing-tab.test.tsx`, `linkedin-tabs-nav.test.tsx`, `linkedin-auto-withdraw-drawer.test.tsx`, `linkedin-invite-card.test.tsx`, `daily-quota-badge.test.tsx`.

**What's broken / unfinished.**
- **The whole page** — see TL;DR #1. The contractor's first job here is probably to swap the `<PassiveLinkedInPanel/>` for `<StartCampaignTab/>` / `<CurrentOutgoingTab/>` / `<DMsTab/>` based on `tab` state.

**Required env / secrets / Playwright profile state.**
- Same as the sub-features the page surfaces (login + Telegram for digests/alerts).

**How to run it locally.**
```bash
cd dashboard && bun run dev
# Open http://127.0.0.1:18790/linkedin
# Confirm the "passive" placeholder text. That's the bug.
```

**Stress-test scenarios.**
1. (After re-wiring.) Mount `StartCampaignTab` → verify the `useAbortablePoll` chain at `StartCampaignTab.tsx:199-273` doesn't double-fire and that `latestSlug` changing doesn't leak intervals.
2. (After re-wiring.) Run `bun test src/tests/linkedin-*.test.tsx` — confirm all 5 tests pass against the now-mounted components.
3. Use the command palette to navigate to "/linkedin" — verify no console errors after navigation.

**Open questions for the operator.**
- What was the intended product? "Start Campaign + Current Outgoing + DMs" three tabs implies the existing components; is that still right?
- Should `LinkedInSessionPanel` live on `/linkedin` (above the tabs) or on `/settings`?
- Should `AutoWithdrawDrawer` open from the Current Outgoing tab via the `Manage` button per `CurrentOutgoingTab.tsx:192`?

---

## Cross-cutting concerns

### Rate-limit & account-ban risk

- The `cooldown` system (`dashboard/src/lib/linkedin-bot/cooldown.ts`) has 7 reasons: `weekly_invite_limit`, `checkpoint`, `captcha`, `account_restricted`, `manual`, `burst_throttle`, `navigation_blocked`. Cooldown durations default to 1 h–7 d (`cooldown.ts:48-56`).
- `evaluateCooldown()` is checked by every mutation surface (`/withdraw`, sender, auto-withdraw flow). Acceptance + replies pollers self-disable via the `probeForCooldown` call in `inbox.ts` / `acceptance.ts`.
- The auto-withdraw sweep caps at 10 candidates per cycle (`withdraw.ts:38`) with 5–15 s inter-call delay (BUG-A-16) — stress-test by enabling a rule with a low threshold and a 100-row campaign; verify only 10 ever fire per cycle.
- **`linkedin_auto_withdraw` safeguards `requireNoProfileActivityDays` / `requireNoProfileViewedYou` are unsafe (BUG_AUDIT #030).** Do not turn them on for production withdraws.

### Playwright stability

- Profile dir `~/.openclaw/dashboard/playwright/linkedin-profile/` is cross-process locked via `.openclaw-profile.lock` (PID-file with O_EXCL `wx` open).
- Headed/headless mode switch refuses while refs > 0 (`ContextBusyError`, `playwright-driver.ts:127-130`) — so two simultaneous polls can't trigger a context relaunch.
- All Playwright launches use `playwright-extra` + stealth plugin (`playwright-driver.ts:5-9`). UA + locale + viewport are pinned (`playwright-driver.ts:24-33`).
- **Known noise** (per `KNOWN_ISSUES.md`): "Playwright: ENOENT codesign" on first launch on macOS — Gatekeeper re-codesigns on retry. Not a real bug.

### Authentication on routes

- All `/api/linkedin/*` routes wrap with `withRouteAuth` (cookie + bearer). In `bun run dev` `OPENCLAW_LOCAL_TRUSTED=true` auto-issues the cookie; in production the operator's browser session has it.
- Routes don't enforce origin beyond `withRouteAuth`. Cross-origin requests should fail at the cookie/CSRF layer (recent PR #66 / #67 closed cookie-CSRF gap per recent git log).

### Where audit events land

- `~/.openclaw/dashboard/audit.sqlite` and `~/.openclaw/dashboard/linkedin/notifications.jsonl`.
- Kinds: `li.acceptance_poll`, `li.digest_sent`, `li.replies_sweep`, `li.dm`, `li.post`, `li.invite_withdrawn`. Each route appends best-effort.

---

## Suggested order of attack for the contractor

1. **Read `dashboard/src/app/linkedin/page.tsx` + `LinkedInPageClient.tsx` first** so you understand the "passive panel" placeholder is intentional but stranded.
2. **Get login working.** Boot `bun run dev`, curl `POST /api/linkedin/login {action:"start"}`, sign in, verify `GET /api/linkedin/login?refresh=1` reports `loggedIn:true`. Without this, *nothing else can be tested*.
3. **Smoke-test the three flows headlessly** via `POST /api/flows/linkedin_acceptance`, `POST /api/flows/linkedin_replies`, `POST /api/flows/linkedin_auto_withdraw`. Confirm they 200 or at least give a clean `ok:false note:"..."`.
4. **Re-mount the LinkedIn UI.** Replace the `<PassiveLinkedInPanel/>` in `LinkedInPageClient.tsx` with the real tab components. Wire `LinkedInSessionPanel` somewhere above the tabs so login can be done from the UI. This unblocks everything else.
5. **Run the existing test suite:** `cd dashboard && bun run test` (covers acceptance, inbox, replies, dm, post, sender-lock, runner, cooldown, withdraw, connect-pw, auto-withdraw-rules — see `lib/linkedin-bot/__tests__/`).
6. **Tackle BUG_AUDIT #030, #060, #061, #062, #080** (P1/P2 LinkedIn-tagged). #030 is the only safety-relevant one — the auto-withdraw safeguards literally don't work.
7. **End-to-end test:** create a 1-row "smoke" campaign with your own LinkedIn alt-account, run `bun scripts/send-linkedin.ts --slug smoke --once --dry-run`, then `--once` for real, then `POST /api/linkedin/acceptance {action:"poll"}` once accepted, then verify digest delivery. This exercises the full path the operator actually uses.
8. **Then go after stress-test scenarios** listed per sub-feature — race conditions, lock invariants, partial-scrape, Telegram outage replay.
