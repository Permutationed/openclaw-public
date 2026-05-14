# X Channel + VOICE Pipeline — Handoff

Audience: contractor in India picking up unfinished work, finishing broken
features, and stress-testing everything in the **X (Twitter) channel** and
the **VOICE pipeline** (x-likes → Qwen → drafts → approval).

Out of scope for this doc: Email, LinkedIn, MCP, generic dashboard chrome,
and the `dashboard/src/app/voice/` huddle/voice-routing UI (different
feature, different owner — do **not** touch).

All paths are relative to the workspace root
`~/conductor/workspaces/openclaw/belo-horizonte-v5/`.
Line numbers checked against `origin/main` at commit `3aaf701f`
(2026-05-14, branch `<owner>/belo-horizonte-v5`).

---

## TL;DR — 5 bullets

1. **VOICE generate will fail at runtime out of the box.** Qwen client
   reads `env.LAMBDA_BASE_URL` (defaults to `""` per
   `dashboard/src/lib/env.ts:129`) and `getLambdaApiKey()`
   (`env.ts:92-96`). The OpenAI SDK refuses to build a request against an
   empty `baseURL`, so `POST /api/x-likes/run {action:"generate-drafts"}`
   returns `502` with `errors: ["draft i: ..."]`. Fix = seed
   `LAMBDA_BASE_URL` + `LAMBDA_API_KEY` in env or macOS Keychain (service
   `openclaw-dashboard`, account = var name).
2. **No flows are enabled by default.** `automations.json` is `{ version:
   1, flows: {} }` on first read (`automations-config.ts:135-138`). The
   scheduler only fires what's in `automations.json`. Both `x_likes_poll`
   (`0 */6 * * *`) and `x_drafts_generate` (`0 6 * * *`) are registered
   (`registry.ts:226-251`) but inert until enabled. UI surface to enable
   them lives on `/schedule` (or the contractor can `POST
   /api/flows/automations` directly).
3. **Two parallel "drafts" UIs exist.** `VoiceSection.tsx` (the original
   PR #34 surface, still imported from
   `components/channels/VoiceSection.tsx:60`) is **no longer wired into
   `/x`**. The current `/x` page renders `XPageClient.tsx` (3 tabs:
   Knowledge Base / Posting Queue / Replies). Drafts are now approved
   inside `PostingQueueTab.tsx`+`DraftCard.tsx`. **Open question for
   the operator: should `VoiceSection` be deleted, or re-mounted somewhere?**
   See "Drafts approval UI" sub-feature below.
4. **The Playwright X profile is a single-process resource.** Both the
   scraper (`scrapeLikedTweets`) and the browser sender (`x-browser`)
   share `~/.openclaw/dashboard/playwright/x-profile/`, guarded by a
   PID-file at `.openclaw-profile.lock`
   (`playwright-driver-x.ts:14`). Concurrent scrape + send + manual
   `bun scripts/login-x.ts` will all collide; cold-start scrape of an
   all-time likes feed can take 5+ minutes.
5. **Approval → post end-to-end works (in dry mode).** The Drafts POST
   route enqueues through `enqueueAndRoute` in `x/gate.ts` with
   `forceMode:"draft_only"` by default (`drafts/route.ts:260`), which
   leaves the row in `queue.jsonl` and never publishes. Real publication
   requires either `priority:"now"` on the draft action (forces
   `auto_post`), or flipping `mode.json` for the `posts` pipeline to
   `auto_post`/`approval`. Both code paths are exercised by tests but
   never end-to-end-tested against real X this run.

---

## Sub-features

### 1. X likes scraper (Playwright)

**Goal.** Walk `https://x.com/i/likes` headless in the persistent X
profile, extract every visible tweet card, dedup against `likes.jsonl`,
auto-promote new rows into the VOICE KB (`kb.jsonl`).

**Files** (path:line):
- `dashboard/src/lib/x-likes/scraper.ts:47` `scrapeLikedTweets()` — the
  scroll loop. Default 200 scrolls × 1.5 s = up to 5 minutes.
- `dashboard/src/lib/x-likes/scraper.ts:37` `LikesScrapeError` — thrown
  when no cards visible after 15s (typical: logged out, redirect, DOM
  change). Saves a failure screenshot under
  `~/.openclaw/dashboard/playwright/x-failures/`.
- `dashboard/src/lib/x-likes/scraper.ts:210` `fetchSingleTweet(url)` —
  the "Add tweet URL" path; strict tweetId match.
- `dashboard/src/lib/x-likes/flows.ts:39` `pollAndImportLikes()` —
  scheduler entry point. Combines scrape → dedup append → KB bulk-import.
- `dashboard/src/lib/x/playwright-driver-x.ts:12` `X_PROFILE_DIR`,
  `withXPage()`, `acquireXProfileLockSync()`.
- `dashboard/src/lib/x/x-selectors.ts` — selector constants used by
  both scrape and send.

**API routes / commands / cron:**
- `POST /api/x-likes/run` with `{action:"poll-likes"}` or
  `{action:"scrape"}` (alias). Body params: `fullScan?:boolean`,
  `maxScrolls?:number` (capped at 1000).
- Scheduler entry: `x_likes_poll` (`registry.ts:226-236`), cron
  `0 */6 * * *`. Inert until enabled in `automations.json`.
- Login bootstrap: `bun scripts/login-x.ts` (headed Chromium, 5-min
  timeout). Writes the profile dir; must be re-run if X invalidates the
  session.

**What works:**
- Stall detection (`scraper.ts:104-117`) considers both novelty AND
  scroll-position progress; less prone to early exit on virtualized
  re-renders.
- Incremental anchor is the **newest** known tweet ID by BigInt
  Snowflake comparison (`store.ts:66`, fixes audit A5-11).
- Cross-process file lock on `likes.jsonl` and `kb.jsonl`
  (`store.ts:100-111,150-168` — BUG_AUDIT #122).
- Rate limit 2 invocations / 60s per principal on the run route
  (`run/route.ts:60-62`, BUG_AUDIT #012).

**What's broken / unfinished:**
- **Cold start can hit 5+ min** — first scrape against an account with
  years of likes will scroll the full 200×1.5s. The cron is every 6h, so
  a hung first scrape may overlap with the next; the rate limit only
  blocks duplicate HTTP triggers, not crons. Stress-test risk: two
  in-flight scrapes both acquire the X profile PID lock serially, but
  the second times out at `withOsFileLock` (10s, `store.ts:109`) once
  the first reaches the `appendNewLikes` step.
- **Failure screenshots accumulate forever** — no cleanup of
  `x-failures/` (`playwright-driver-x.ts:13`). Will grow into thousands
  of PNGs on a noisy account.
- **`fetchSingleTweet` returns `null` for any non-canonical URL** —
  share-sheet `/i/web/status/<id>` is supposed to work
  (`scraper.ts:215-220`), but it depends on X server-side redirecting
  `/<id>/status/<id>` correctly. Unknown how brittle this is to X
  changes; no integration test covers the live redirect.
- **No way to clear/reset `likes.jsonl`** through the UI — must
  hand-delete the file.

**Required env / secrets:**
- A working logged-in X session at
  `~/.openclaw/dashboard/playwright/x-profile/`. Bootstrap with
  `bun scripts/login-x.ts`.
- No env vars specifically for scraping.

**How to run it locally:**
```bash
# One-time login (headed Chromium pops up):
cd dashboard && bun scripts/login-x.ts

# Manual scrape via API (after starting `npm run dev` in dashboard):
curl -X POST http://127.0.0.1:18790/api/x-likes/run \
  -H 'content-type: application/json' \
  --cookie 'openclaw-session=<from /api/auth/login or dev auto-cookie>' \
  -d '{"action":"poll-likes","maxScrolls":50}' | jq

# Or via VoiceSection / Posting Queue tab "Generate draft" button (which
# also triggers scrape if needed via a different path — see PostingQueueTab.tsx).
```

**Stress-test scenarios:**
1. **Cold-start full scrape:** delete `~/.openclaw/dashboard/x-likes/`
   then `POST /api/x-likes/run {action:"poll-likes","fullScan":true}`.
   Expect 1k-5k likes imported, run time 3-7 min, no duplicates in
   `likes.jsonl`, KB populated with all `included` entries. Watch for
   `LikesScrapeError` if cards don't render (means session expired).
2. **Concurrent scrape collision:** fire two POSTs back-to-back. The
   route rate-limit (`run/route.ts:60`) should 429 the second. If you
   bypass it (e.g. CLI call) the OS file lock on `likes.jsonl` should
   serialize them; verify no duplicate rows in the JSONL.
3. **X session expired mid-scrape:** kill cookies in
   `x-profile/Default/Cookies` between scrolls. Expect
   `LikesScrapeError` plus a screenshot under `x-failures/`. Route
   returns 502 with the screenshot path.
4. **DOM skin change:** simulate by editing `X_SELECTORS.tweetCard[0]`
   to a garbage selector. Confirm scraper fails fast (15s wait → throw)
   rather than scrolling 200× into empty content.
5. **Profile-lock contention:** start `bun scripts/login-x.ts` then
   `POST /api/x-likes/run` — second call should throw
   `XProfileLockedError` via `acquirePidLockSync`
   (`playwright-driver-x.ts:65-67`).

**Open questions for the operator:**
- Should we cleanup screenshots in `x-failures/` automatically (e.g.
  keep last 100)?
- Is the 200-scroll default OK or should it auto-bump for fullScan?
- Should the all-time first scrape have its own progress-streamed
  endpoint instead of a 5-min blocking HTTP POST?

---

### 2. Knowledge base (jsonl-store)

**Goal.** Append-only `likes.jsonl` (raw scraped feed), curated
`kb.jsonl` (status=included|excluded, source=like|manual), `drafts.jsonl`
(state machine), `settings.json` (VOICE on/off + updatedAt). All under
`~/.openclaw/dashboard/x-likes/`.

**Files** (path:line):
- `dashboard/src/lib/x-likes/store.ts:28-32` file-path getters
  (`LIKES_FILE`, `KB_FILE`, `DRAFTS_FILE`, `SETTINGS_FILE`).
- `dashboard/src/lib/x-likes/store.ts:100` `appendNewLikes()` —
  in-process + OS-level dedup-append.
- `dashboard/src/lib/x-likes/store.ts:131,150` `addKbEntry()`,
  `addKbEntries()` (bulk).
- `dashboard/src/lib/x-likes/store.ts:170` `setKbStatus()` — full
  rewrite on toggle.
- `dashboard/src/lib/x-likes/store.ts:243` `transitionDraft()` — atomic
  pending→approved/rejected (BUG_AUDIT #031: cross-process locked).
- `dashboard/src/lib/x-likes/store.ts:274-336` settings reader with
  `SettingsCorruptError` (fail-closed on malformed file).
- `dashboard/src/lib/x-likes/types.ts` — `RawLike`, `KbEntry`, `Draft`,
  `VoiceSettings` types.
- `dashboard/src/lib/jsonl-store.ts` — generic append/read/rewrite.
- `dashboard/src/lib/x/locks.ts`, `dashboard/src/lib/file-lock.ts`,
  `dashboard/src/lib/cross-process-lock.ts` — locking primitives.

**API routes / commands:**
- `GET /api/x-likes/kb?status=included&limit=100&offset=0&search=…` —
  paginated KB list. Server-side filter, returns `{entries, total,
  limit, offset}`.
- `POST /api/x-likes/kb` with `{action:"exclude"|"reinclude","id":…}`
  or `{action:"add-by-url","url":…}`. The add-by-url path drives
  Playwright to fetch a single tweet.
- `GET /api/x-likes/drafts` — list (default = pending + last-24h
  terminal rows).
- `POST /api/x-likes/drafts` with `{action,id,editedText?,priority?}`.
  Action enum: `approve | edit-and-approve | reject`.
- `GET|POST /api/x-likes/settings` — read or toggle the kill switch.

**What works:**
- Per-line JSONL parsing so one torn row doesn't drop the whole store.
- Cross-process file locks (POSIX `flock` via
  `acquireCrossProcessLock`) on every mutate path.
- Settings validation is strict — `{"enabled":"false"}` throws
  `SettingsCorruptError` (`store.ts:322`), not silently re-enable.
- `SettingsCorruptError` returns 503 with `settingsCorrupt:true` from
  `/api/x-likes/settings` GET (`settings/route.ts:18-31`); UI shows a
  repair hint and disables actions.

**What's broken / unfinished:**
- **No KB GC.** `kb.jsonl` rewrites the whole file on every
  `setKbStatus` (`store.ts:186`). At 10k entries the
  `rewriteJsonlAtomic` writes ~3-5 MB on every "Remove" click.
- **`readKb()` loads everything into memory.** The GET route filters
  in JS after reading (`api/x-likes/kb/route.ts:44-51`). Fine at 5k
  rows, ugly at 100k. BUG_AUDIT #028 (`kb/route.ts:44-56`) flagged
  this but no streaming-read fix landed.
- **No way to bulk-import URLs.** Only one-at-a-time via the "Add"
  input. Manual operator workflow.
- **No KB export** (CSV / JSON dump) — would be nice for backup or
  off-line analysis.

**Required env / secrets:** none beyond a writable
`~/.openclaw/dashboard/x-likes/` directory.

**How to run it locally:**
```bash
# Read KB:
curl 'http://127.0.0.1:18790/api/x-likes/kb?status=included&limit=10' --cookie '…'

# Add by URL:
curl -X POST http://127.0.0.1:18790/api/x-likes/kb \
  -H 'content-type: application/json' --cookie '…' \
  -d '{"action":"add-by-url","url":"https://x.com/jack/status/20"}'

# Exclude an entry:
curl -X POST http://127.0.0.1:18790/api/x-likes/kb \
  -H 'content-type: application/json' --cookie '…' \
  -d '{"action":"exclude","id":"01ABCD…"}'
```

**Stress-test scenarios:**
1. **Corrupt `settings.json`:** `echo 'not-json' > ~/.openclaw/dashboard/x-likes/settings.json`,
   then GET `/api/x-likes/settings`. Expect 503 + `settingsCorrupt:true`.
   POST with `{"enabled":true}` should rewrite the file cleanly.
2. **Concurrent KB rewrites:** spawn 20 parallel curls flipping the
   same id exclude↔reinclude. Final state should match the latest
   call; no truncated/empty `kb.jsonl`.
3. **Search-after-paginate:** populate 1000 KB rows, then call `GET
   /api/x-likes/kb?search=foo&limit=10&offset=950`. Verify `total`
   reflects the filtered count, not the unfiltered one.
4. **Cross-process dedup:** run two dashboard processes (e.g. both
   `npm run dev` on different ports against the same `~/.openclaw`),
   trigger scrape on both. Confirm `likes.jsonl` has zero duplicate
   `tweetId` entries.
5. **`/api/x-likes/kb` 404 vs 502:** add-by-url with a malformed URL
   should 404. With Playwright in a broken state (e.g. profile dir
   chmod 000) should 502 with a redacted error (BUG_AUDIT #082).

**Open questions for the operator:**
- Cap on KB size? Aggressively excluding old rows?
- Should `kb.jsonl` use SQLite instead once it crosses 10k rows?

---

### 3. Filters

**Goal.** Reject drafts that contain `@mention`, URL, bare domain,
hashtag, or are outside `20 ≤ codepointLength ≤ 280`. Applied at
generation time (post-model) AND at approval time (so manual edits
can't slip past). Used by `/api/channels/x/draft/route.ts:47` too.

**Files** (path:line):
- `dashboard/src/lib/x-likes/filters.ts:95` `filterOne(text, opts)` —
  single-string check used at approve-time.
- `dashboard/src/lib/x-likes/filters.ts:114` `filterDrafts(candidates,
  existingPending)` — batch dedup + filter for generation.
- `dashboard/src/lib/x-likes/filters.ts:30-56` TLD allowlist (top-100).
  Bare domains in the body get rejected because X auto-links them.
- Codepoint length helper: `dashboard/src/lib/x/codepoint-length.ts`.

**API routes:** none directly; filters are pure functions called from
flows + the draft route + the channels/x/draft route.

**What works:**
- Both protocol URLs (`https?://`) and bare URLs (`www.foo.com`,
  `tryastraea.com/path`) caught.
- Codepoint-length parity with `validate()` (the X gate) and X itself
  (fix C-9), so emoji-heavy posts aren't double-counted.
- Normalised dedupe (`filters.ts:141`) lowercases + strips punctuation.

**What's broken / unfinished:**
- **TLD list is hand-curated.** New gTLDs (`.ape`, `.luxe`, etc.)
  won't be caught. The comment at `filters.ts:25-29` accepts this
  trade-off explicitly ("the human is the last gate"), but a
  contractor stress-testing should at minimum confirm `.com/.org/.io`
  catch everything Twitter auto-links from the top-100 list.
- **Mention regex is `@[A-Za-z0-9_]+`** — matches RFC handle shape
  but X actually allows up to 15 chars. The regex passes that
  superset, so safe.
- **No filter for unicode look-alikes** (Cyrillic 'a' in a mention,
  zero-width joiners). Probably out of scope but worth noting.

**Required env / secrets:** none.

**How to run it locally:** unit tests only — no HTTP surface.
```bash
cd dashboard && bun test src/lib/x-likes/__tests__/filters.test.ts
```

**Stress-test scenarios:**
1. **Boundary length:** generate 19-char, 20-char, 280-char, 281-char
   drafts (counting codepoints). Confirm 20 and 280 pass, 19 and 281
   reject.
2. **Bare-domain edge cases:** "Check tryastraea.com" — reject.
   "Email me a@b.co" — reject (looks like a mention AND a bare
   domain). "Just say hi.io" — reject. "the io of the world" —
   accept.
3. **Emoji tweet:** generate a 200-emoji string. Should accept
   because codepointLength counts the cluster, not the UTF-16 size.
   Verify it passes filter AND passes `validate()` in
   `lib/x/rules.ts`.
4. **Dedup against pending:** generate 30 drafts, append 29 to
   `drafts.jsonl` with `status:"pending"`, regenerate — the 30th
   should still pass; the 29 should each be rejected as "duplicate of
   pending draft".
5. **Mention disguised as URL:** "@user via https://x.com" — should
   reject for mention OR URL (it currently rejects mention first; OK
   either way).

**Open questions for the operator:**
- Should `.ai`, `.so`, `.gg` etc. all stay in the allowlist or be
  parameterized so the user can extend without re-deploying?
- Is the "no hashtag" rule absolute, or should the contractor make it
  configurable per-account?

---

### 4. Qwen draft generation (H100 client)

**Goal.** Few-shot Qwen-72B against `kb.jsonl` (status=included).
Sample 30 KB rows per call, request `n` independent completions
(default 20), bound concurrency to 8 to avoid melting the H100,
filter results, append survivors to `drafts.jsonl`.

**Files** (path:line):
- `dashboard/src/lib/x-likes/h100-client.ts:59-66` `client()` — builds
  an `OpenAI` SDK instance with `apiKey =
  getLambdaApiKey() || "EMPTY"` (vLLM accepts any non-empty key) and
  `baseURL = env.LAMBDA_BASE_URL`.
- `dashboard/src/lib/x-likes/h100-client.ts:96-124` `buildSystemPrompt`
  — the few-shot template. Escapes `&<>` in KB text (prompt-injection
  guard C-50).
- `dashboard/src/lib/x-likes/h100-client.ts:164` `generateDrafts()` —
  fans out N parallel calls, returns `{drafts, promptUsed, modelUsed,
  errors}`.
- `dashboard/src/lib/x-likes/h100-client.ts:29-34` constants:
  `MAX_N=100`, `MAX_PARALLEL_CALLS=8`, `clampN()`.
- `dashboard/src/lib/x-likes/flows.ts:182` `generateAndAppendDrafts()`
  — locks, settings recheck, filter, persist.
- `dashboard/src/lib/env.ts:103-136` env getters; the **load-bearing
  defaults are at line 129 (`LAMBDA_BASE_URL: process.env.LAMBDA_BASE_URL
  ?? OC_LAMBDA.baseUrl ?? ""`) and line 134
  (`LAMBDA_API_KEY: …`).
- `dashboard/src/lib/env.ts:57-82` reads
  `~/.openclaw/openclaw.json` `models.providers.lambda.{baseUrl,
  apiKey, models[0].id}` as a third-tier fallback after env+keychain
  (M19 fix).

**API routes / commands / cron:**
- `POST /api/x-likes/run` with `{action:"generate-drafts"|"generate",
  n?:number,force?:boolean}`. Caps: `n` clamped to [1,100], 2/60s
  rate limit per principal.
- Scheduler entry: `x_drafts_generate` (`registry.ts:237-251`), cron
  `0 6 * * *`, inert until enabled.

**What works:**
- N-call fan-out with bounded concurrency (`pMap`,
  `h100-client.ts:135-156`); each call samples a fresh 30-shot.
- Approve-time refilter (`drafts/route.ts:158-188`) so edited text
  can't bypass.
- VOICE OFF kill switch is absolute (`flows.ts:202-218,303-310`);
  even `{force:true}` doesn't override it. Settings re-read under the
  generation lock right before persist closes the toggle-mid-run
  TOCTOU.
- Single-flight via `withLock(GENERATION_LOCK_KEY, …)` so two cron
  ticks / a cron+UI button concurrency can't both append drafts.
- Per-draft escaping of KB text (`escapeKbText`) so a tweet
  containing `</kb-source>` can't break out of the system prompt.

**What's broken / unfinished — RUNTIME-CRITICAL:**
- **`LAMBDA_BASE_URL` defaults to empty string** (`env.ts:129`). The
  OpenAI SDK refuses to construct a request against `baseURL=""` and
  throws synchronously. Result: every `generate-drafts` call returns
  `502 errors:[...]`. **This is the headline runtime failure for the
  whole VOICE pipeline.**
- **`client()` reads `env.LAMBDA_BASE_URL` at call time but
  `env.LAMBDA_BASE_URL` is set at module load**
  (`h100-client.ts:63`, `env.ts:129`). So even after the operator
  seeds the keychain, the dashboard must be restarted. By contrast,
  `getLambdaApiKey()` IS lazy and reads keychain fresh
  (`env.ts:92`). Asymmetric — worth fixing or documenting loudly.
- **No prompt versioning.** Every change to `buildSystemPrompt`
  silently changes the voice. No A/B knob.
- **Token budget is hard-coded `MAX_OUTPUT_TOKENS=120`**
  (`h100-client.ts:21`). That's ~280 chars best-case but Qwen can
  truncate mid-word. No retry on truncation.
- **No backoff / retry on Lambda 429 / 5xx.** Each task swallows the
  error into `errors[]` and returns `null`; the route returns
  ok:true if at least one survived.
- **Stale-key cache for Qwen apparently fixed in FIX_AUDIT.md
  #049** (`lib/llm/qwen-chat.ts:54-95`) — but `h100-client.ts:59`
  builds a fresh `new OpenAI(...)` per call, NOT cached. So this is
  fine in isolation, but watch for the contractor adding a cache and
  re-introducing the stale-cred bug.

**Required env / secrets:**

| Account (keychain `openclaw-dashboard`) / Env var | Required? | Default | Source of truth |
|----|---|---|---|
| `LAMBDA_BASE_URL` | **yes** | `""` (broken) | `env.ts:129` |
| `LAMBDA_API_KEY` | **yes** | `""` (broken) | `env.ts:134`; `getLambdaApiKey()` is lazy |
| `LAMBDA_MODEL` | optional | `Qwen/Qwen2.5-72B-Instruct-AWQ` | `env.ts:135-136` |

Resolution order (`env.ts:15-17`, `secrets.ts`):
**`process.env.<NAME>` → Keychain (service `openclaw-dashboard`,
account = var name) → `~/.openclaw/openclaw.json` `models.providers.lambda.*`**.

**How to run it locally:**

```bash
# Seed the secrets (Keychain is preferred; env is fine for ad-hoc tests):
security add-generic-password -U -s openclaw-dashboard -a LAMBDA_BASE_URL \
  -w 'http://<YOUR_H100_HOST>:8000/v1'        # or wherever the H100 is
security add-generic-password -U -s openclaw-dashboard -a LAMBDA_API_KEY \
  -w '<the lambda key>'

# Sanity check the endpoint:
LAMBDA_BASE_URL=$(security find-generic-password -s openclaw-dashboard -a LAMBDA_BASE_URL -w)
LAMBDA_API_KEY=$(security find-generic-password -s openclaw-dashboard -a LAMBDA_API_KEY -w)
curl -fsS "$LAMBDA_BASE_URL/models" -H "Authorization: Bearer $LAMBDA_API_KEY" | jq '.data[].id'
# Expect: ["Qwen/Qwen2.5-72B-Instruct-AWQ"]

# Restart the dashboard so env.LAMBDA_BASE_URL re-reads the keychain.
# Then trigger generation:
curl -X POST http://127.0.0.1:18790/api/x-likes/run \
  -H 'content-type: application/json' --cookie '…' \
  -d '{"action":"generate-drafts","n":5,"force":true}' | jq
# Expect: { ok:true, generated:5, result:{ data:{kept:5,...}, ... } }
```

**Stress-test scenarios:**
1. **Empty KB:** wipe `kb.jsonl` then call generate. Expect `ok:false,
   error:"corpus empty"` from `flows.ts:248-264`, no drafts appended.
2. **Lambda 401 (bad key):** point env at H100 with a wrong key.
   Expect `ok:false`, route 502, error string `"draft 0: …
   invalid_api_key …"` × N tasks.
3. **Lambda hung (accepts connection, never responds):** verify the
   60s timeout in `h100-client.ts:22` kicks in. Currently the **route
   has no outer timeout** — BUG_AUDIT #053 (`channels/[channel]/draft/`
   has it too). Confirm the response is `502` after ~60s and that the
   dashboard isn't pinned.
4. **VOICE toggled OFF mid-run:** kick a `n:50` generation, then POST
   `/api/x-likes/settings {"enabled":false}` while in flight.
   `flows.ts:303-310` should refuse to persist any of the 50 drafts.
5. **Concurrent cron + UI button:** enable `x_drafts_generate` for
   minute-cron, then mash the "Generate now" button. `withLock`
   should serialize; the second caller gets the first's result (or
   `queue full` skip if pending count crosses
   `DEFAULT_SKIP_AT=8`).

**Open questions for the operator:**
- Should we add an OpenAI-SDK-style retry-with-backoff on 429? The
  H100 is single-tenant so probably no, but contractor might see it
  on big batches.
- Is 30-shot the right context size, or should it scale with `n`?
- Should generation default to `force:false` (skip when ≥8 pending)
  or `force:true` (always run)? The UI currently passes `force:true`
  on the button (`VoiceSection.tsx:250-251`).

---

### 5. Drafts approval UI

**This is the most confused area in the codebase right now.** There are
two parallel UIs:

#### 5a. `VoiceSection` — the original PR #34 surface (orphan)

**File:** `dashboard/src/components/channels/VoiceSection.tsx:60` — full
section with DRAFTS panel + CORPUS panel + on/off toggle + Scrape /
Generate / Refresh buttons. Has a working test
(`VoiceSection.test.tsx`). **Not mounted anywhere on `/x`.**
Confirmed by grep: only the test and a self-reference in the file
itself.

#### 5b. `PostingQueueTab` + `KnowledgeBaseTab` + `RepliesTab` — current `/x`

**Files:**
- `dashboard/src/app/x/page.tsx:1-7` — renders `XPageClient`.
- `dashboard/src/components/channels/XPageClient.tsx:15` — 3-tab
  shell with counts polled every 8s via `useAbortablePoll`
  (BUG_AUDIT #015/#016/#084-style fix).
- `dashboard/src/components/channels/x/XTabsNav.tsx` — tabs.
- `dashboard/src/components/channels/x/PostingQueueTab.tsx:18` — the
  "Posting Queue" tab, two-column pending|recent with a composer
  textarea and `Generate draft` button hitting
  `/api/x-likes/run`. Note: "Save as draft" and "Schedule post"
  buttons are **stubbed disabled** (`PostingQueueTab.tsx:144-156`).
- `dashboard/src/components/channels/x/KnowledgeBaseTab.tsx` — the
  KB management UI.
- `dashboard/src/components/channels/x/RepliesTab.tsx` — the
  replies-suggestion UI (drives `/api/x/replies`).
- `dashboard/src/components/channels/x/DraftCard.tsx` — per-draft
  approve / edit / reject controls.

**Goal.** Render pending drafts, let user approve/edit/reject; on
approve, POST `/api/x-likes/drafts {action,id,priority?}`.

**API routes:** see "drafts" routes in the Knowledge base section.

**What works:**
- 8s polling with proper abort + visibility-pause (XPageClient).
- Composer counter colours warn at >260 chars, hard limit 280
  (`PostingQueueTab.tsx:106,14`).
- Approve / edit-and-approve / reject all routed through
  `transitionDraft` (atomic, cross-process locked).
- Edited text re-filtered server-side
  (`drafts/route.ts:151-166`).
- Server enforces VOICE-OFF kill switch and rejects approves with
  409 (`drafts/route.ts:138-143`).

**What's broken / unfinished:**
- **VoiceSection is dead code** — but the tests still run and pass.
  Either re-mount it on `/x` (e.g. as a 4th tab "Voice") or delete
  the component and its test. **Open question for the operator.**
- **"Save as draft" and "Schedule post" composer buttons are
  stubs** (`PostingQueueTab.tsx:143-156`, attribute
  `disabled title="not yet wired"`). Composer can only "Generate
  draft" via the model; you can't type-and-save a draft.
- **Approve defaults to `forceMode:"draft_only"`**
  (`drafts/route.ts:260`). That means clicking "Post" in the UI
  enqueues but does NOT publish. To actually post you either: (a)
  set `mode.json` posts pipeline to `auto_post`, or (b) include
  `priority:"now"` in the action body. The UI currently does
  neither (`DraftCard.tsx` — verify, but the calls in
  `VoiceSection.tsx:155-185` and `PostingQueueTab` are simple
  `{action,id,editedText?}`). So **right now "Post" in the UI is
  effectively "queue as draft for later manual send"**. **Open
  question for the operator** — is that the intended behaviour?
- **No undo on reject.** Reject is a one-way state.
- **No "post-edited" approval shows up in `recent`**
  (`PostingQueueTab.tsx:66-75` only includes `status:"sent"`).
  Approved-but-queued rows ("draft_kept" outcome) silently
  disappear from the UI. **Stress-test this.**

**Required env / secrets:** none beyond what the underlying routes
need.

**How to run it locally:**
```bash
cd dashboard && npm run dev
# Open http://127.0.0.1:18790/x
# Tabs: Knowledge base | Posting Queue | Replies
```

**Stress-test scenarios:**
1. **Approve a pending draft when VOICE is OFF:** POST
   `/api/x-likes/settings {"enabled":false}` then click "Post" on a
   pending row. Expect 409 + error UI; row stays pending.
2. **Race two approve clicks on the same id:** open two browser
   tabs, click "Post" simultaneously. The second one should 409
   "wrong_status" (atomic claim, `drafts/route.ts:195-211`).
3. **Edit to over-280 chars:** type a 350-char edit and approve.
   Expect 400 + "edited text rejected: too long". The browser
   composer counter shows 350; the server enforces.
4. **Settings corrupt mid-approval:** start approving (it takes
   ~10s if Lambda is hitting the gate), `echo 'x' >
   settings.json` mid-flight. Verify the post-claim recheck
   (`drafts/route.ts:220-255`) catches it and the row goes to
   `error`.
5. **Tab counts drift:** force a 500 on `/api/x-likes/drafts` (e.g.
   chmod 000 the file), confirm `XPageClient.tsx:57-64`
   preserves last-known counts instead of flipping to 0.

**Open questions for the operator:**
- Is `VoiceSection.tsx` orphaned on purpose? Delete or remount?
- Should approve default to `priority:"now"` (immediate publish) or
  stay `draft_only`?
- The composer "Save as draft" / "Schedule post" stubs — kill them
  or implement them?

---

### 6. X gate / pacer enqueue

**Goal.** Single chokepoint for everything that publishes to X. Owns:
mode (`draft_only` / `approval` / `auto_post`) per pipeline (`posts`
vs `replies`), pause flag, rules validation (`max_length`,
`banned_phrases`, `required_disclaimers`), per-day caps, vendor
dispatch (Postiz HTTP or Playwright browser), approval-bridge
Telegram round-trip, sent-first journal pattern.

**Files** (path:line):
- `dashboard/src/lib/x/gate.ts:126` `enqueueAndRoute()` — entry
  point.
- `dashboard/src/lib/x/gate.ts:266` `resolveVendor()` — strict
  allowlist (`postiz | browser`).
- `dashboard/src/lib/x/gate.ts:325` `scheduleApproval()` — fires the
  Telegram approval in background, races against 6h dead-letter.
- `dashboard/src/lib/x/gate.ts:445-618` `doRunAutoPost()` — atomic
  claim, validate, cap check, vendor dispatch.
- `dashboard/src/lib/x/gate.ts:663` `enforceDailyCaps()` — UTC
  midnight rollover, dedupes the sent.jsonl journal by id (C-22).
- `dashboard/src/lib/x/gate.ts:779` `reconcileStaleXApproval()` —
  boot reconciliation for stuck `pending_approval`/`sending` rows.
- `dashboard/src/lib/x/mode.ts:50` `loadMode()`, `:70` `setMode()`,
  `:82` `setActiveSender()`.
- `dashboard/src/lib/x/rules.ts:33` `loadRules()` — read+validate
  `rules.json`; falls back to safe defaults
  (`max_posts_per_day=3, max_replies_per_target=1`).
- `dashboard/src/lib/x/locks.ts` — `withLock` / `withCrossProcessLock`
  / `writeFileAtomic`.
- `dashboard/src/lib/channels/x.ts` — `sendX` (Postiz), URL parsers.
- `dashboard/src/lib/channels/x-browser.ts` — `sendXViaBrowser`
  (Playwright tweet box).

**API routes:**
- `POST /api/channels/x/draft` — direct enqueue (bypasses VOICE
  pipeline). Used by the composer? Verify in `PostingQueueTab.tsx`
  — currently the only mutating composer route is "Generate draft"
  which goes through `/api/x-likes/run`. So `channels/x/draft` is
  effectively unused by the UI but available for CLI/agent use.
- `GET|POST /api/channels/x/mode` — read/flip mode + sender.
- `POST /api/channels/x/reply` — file a reply suggestion.
- `POST /api/channels/x/post-delete` — drive the browser delete.
- `GET /api/channels/x/login-status` — check the persistent profile
  (opens Chromium ~2s, don't poll faster than every few seconds).
- `GET /api/channels/x/status` — full snapshot for the UI.
- `GET /api/channels/x/topics` — topic store.

**What works:**
- Cross-process gate lock on the claim path
  (`gate.ts:528-553`) prevents two dashboards from both claiming
  the same queued row.
- Validation happens at enqueue time (C-25,
  `gate.ts:183-204`) — rules violation is surfaced immediately
  instead of sitting in the queue.
- Sent-first journal pattern: append `status:"sending"` to
  `sent.jsonl` before queue rewrite, so a crash leaves a forensic
  trail (`gate.ts:546-548`).
- Cap-blocked items stay `queued` (with `errorMessage`) so the next
  UTC-midnight roll picks them up (`gate.ts:497-514`, fixes
  "orphan" bug).
- 6h dead-letter on `pending_approval` (`gate.ts:323-345`).
- Crash-recovery on boot (`reconcileStaleXApproval`,
  `gate.ts:779-844`).

**What's broken / unfinished:**
- **Postiz vs browser sender selection.** Default
  `activeSender:"postiz"` (`mode.ts:27`). Postiz needs a separate
  config (`isPostizConfigured()`, `lib/channels/x.ts`); without it,
  sends will 502 inside `sendX`. The `browser` sender needs a
  logged-in X profile. **The contractor should test BOTH paths.**
- **`/api/channels/x/draft` filters via `filterOne(text,
  {minLength:1})`** (`draft/route.ts:47`) — i.e. it accepts
  20-codepoint posts? No — `minLength:1` so a 1-char post is OK
  here. Asymmetric with VOICE drafts (minLength=20). **Intentional
  or oversight?** Reasonable for replies; not great for top-level
  posts. **Open question for the operator.**
- **Browser delete only takes a `tweetId` or `tweetUrl`, no batch.**
  Killing 20 bad posts is 20 HTTP calls.
- **No UI surface for editing `rules.json` or per-day caps.** All
  CLI / hand-edit.
- **Approval mode requires the approval-bridge process running on
  18792** with `APPROVAL_BRIDGE_TOKEN` in keychain. If the bridge
  is down, `scheduleApproval` will hang until the 6h dead-letter.

**Required env / secrets:**
- For Postiz path: see `lib/channels/x.ts` (not in this scope).
- For browser path: logged-in `x-profile`.
- For approval path: bridge running, `APPROVAL_BRIDGE_TOKEN` set.

**How to run it locally:**
```bash
# Flip posts pipeline to auto_post for a real publish:
curl -X POST http://127.0.0.1:18790/api/channels/x/mode \
  -H 'content-type: application/json' --cookie '…' \
  -d '{"pipeline":"posts","mode":"auto_post"}'

# Switch sender to browser:
curl -X POST http://127.0.0.1:18790/api/channels/x/mode \
  -H 'content-type: application/json' --cookie '…' \
  -d '{"activeSender":"browser"}'

# Enqueue a test post (bypasses VOICE):
curl -X POST http://127.0.0.1:18790/api/channels/x/draft \
  -H 'content-type: application/json' --cookie '…' \
  -d '{"text":"hello from contractor smoke test","kind":"post"}'

# Status:
curl 'http://127.0.0.1:18790/api/channels/x/status' --cookie '…' | jq
```

**Stress-test scenarios:**
1. **Daily cap enforcement:** set `max_posts_per_day:1` in
   `rules.json`, post once (auto_post mode), then post again.
   Second should stay `queued` with `errorMessage` mentioning the
   cap.
2. **Approval mode + bridge down:** enqueue with mode=approval.
   Watch the row sit `pending_approval` for 6h, then auto-error
   via `reconcileStaleXApproval` on next boot (verify by manually
   advancing the clock or shortening the dead-letter for the
   test).
3. **Sender vendor typo:** `X_SENDER=tweetdeck` env var; the route
   should refuse with `invalid X sender vendor` (auto_failed
   outcome, not raw 500). See `gate.ts:266-274`.
4. **Concurrent claim race:** two dashboard processes, both
   approving the same X queue row. Cross-process lock should let
   only one claim; the other observes the row missing and returns
   `auto_failed: "item no longer in queue at claim time"`.
5. **Crash mid-send:** kill the dashboard process between
   `appendItem(sentFile, sending)` and `sendForVendor`. On
   restart, `reconcileStaleXApproval` should flip the orphan
   `sending` row to `error` with a "crash-recovery" message.

**Open questions for the operator:**
- Default mode for `posts` pipeline — keep `draft_only`, or flip to
  `approval` for production?
- Postiz vs browser — which is the canonical path? Both exist; the
  browser path is "free" but fragile.
- Should `max_posts_per_day` default to 3 forever, or be parameterized
  by audience size?

---

### 7. X channel posting (browser / Postiz)

**Goal.** Actually publish a tweet, given a validated body and
optional reply target.

**Files:**
- `dashboard/src/lib/channels/x.ts` — Postiz REST client (and shared
  URL parsers: `tweetIdFromUrl`, `authorHandleFromUrl`).
- `dashboard/src/lib/channels/x-browser.ts` — Playwright form-fill
  send. Uses the persistent X profile.
- `dashboard/src/lib/channels/x-browser-delete.ts` — driven by
  `/api/channels/x/post-delete`.

**API routes:** see "X gate / pacer enqueue" — posting is downstream
of the gate.

**What works:** both paths exist and have tests
(`lib/channels/__tests__/x-browser-delete.test.ts` under vitest).
Vendor exception normalization in the gate
(`gate.ts:571-577`).

**What's broken / unfinished:**
- **Postiz config probably needs OAuth tokens** the contractor
  doesn't have — out-of-scope for this run unless the operator provides.
- **Browser sender needs a fresh X login session every time X
  invalidates** (typically 30-60 days). `bun scripts/login-x.ts`
  is the bootstrap.
- **No images / media support** in the browser sender — text-only
  tweets.
- **Reply paths reject share-sheet URLs without an extractable
  handle** (`gate.ts:645-661` `extractReplyTarget`). The bucket key
  falls back to `tweet:<id>` (`gate.ts:712-717`); cap accounting
  works but the audit string is uglier.

**Required env / secrets:**
- Postiz: see `isPostizConfigured()`.
- Browser: logged-in `x-profile`.

**How to run it locally:** see "X gate / pacer enqueue" above.

**Stress-test scenarios:**
1. **Browser send with a 280-codepoint emoji body.** Confirm it
   composes and posts; verify the `postedTweetId`/`postedUrl` round-trip
   into `drafts.jsonl` and `sent.jsonl`.
2. **Postiz 429.** Force a vendor-side error via a stub or rate-limit
   the local Postiz mock. Confirm the row lands `error` with the
   vendor message, NOT 500.
3. **Reply to a deleted tweet.** Enqueue a reply to a tweet you just
   deleted; expect a clean vendor error and row → `error`, not a
   crash.
4. **Delete a tweet that doesn't exist.** Confirm 502 with redacted
   error (`post-delete/route.ts:82-87`).
5. **2-min delete cycle:** send, then delete, then re-send same text
   — verify dedup (`filterDrafts` against pending) and cap counting
   still work.

**Open questions for the operator:**
- Is Postiz still in use, or is browser the canonical path now?
- Image/media support roadmap?

---

### 8. X page UI

**Goal.** Single page `/x` with three tabs (KB / Queue / Replies),
live counts in a 8s poll loop.

**Files:**
- `dashboard/src/app/x/page.tsx`
- `dashboard/src/components/channels/XPageClient.tsx`
- `dashboard/src/components/channels/x/*` (Tabs, Cards, etc.)
- Hooks: `dashboard/src/hooks/useAbortablePoll.ts`
- UI primitives: `dashboard/src/components/ui/primitives.tsx`,
  `Pill.tsx`.

**API routes consumed:**
- `/api/x-likes/kb`, `/api/x-likes/drafts`, `/api/x-likes/settings`,
  `/api/x-likes/run`
- `/api/x/replies` (replies tab; this is in `dashboard/src/app/api/x/`
  — out of strict x-likes scope but rendered on the same page).
- `/api/channels/x/login-status` for the connection indicator.

**What works:** abortable polls with visibility pause; last-known
counts on transient errors (BUG_AUDIT #015).

**What's broken / unfinished:** see Drafts approval UI — the dead
`VoiceSection.tsx` is the biggest oddity.

**Stress-test scenarios:**
1. **Tab switch under load:** while a 50-draft generate is in
   flight, rapidly switch KB ↔ Queue ↔ Replies. No stale state
   should remain.
2. **Hide tab while polling:** background the browser tab; the poll
   should pause (`useAbortablePoll pauseWhenHidden:true`). Foreground
   → resume.
3. **500 on each tab's primary route:** chmod the JSONLs unreadable;
   confirm each tab degrades to "Loading…" / last-known counts and
   doesn't crash the whole page.

**Open questions for the operator:**
- Should tab counts include error rows or just pending?
- Replies tab integration with VOICE corpus — should suggestions be
  KB-grounded the same way drafts are?

---

## Cross-cutting concerns

### Playwright X profile maintenance

- Single profile dir: `~/.openclaw/dashboard/playwright/x-profile/`.
  Hold across: scrape, single-tweet fetch, browser send, browser
  delete, replies scraper (`lib/x/mention-scraper.ts`), login-status
  check.
- PID lock at `.openclaw-profile.lock` (`playwright-driver-x.ts:14`).
  Throws `XProfileLockedError` if another process owns it. Common
  failure mode: a Chromium left running after a crash.
- Headed vs headless: cannot share simultaneously
  (`acquireXContext`, `playwright-driver-x.ts:81-126`). `login-x.ts`
  closes any headless context first.
- Failure screenshots: `x-failures/`. Never auto-cleaned.
- **Re-bootstrap when:** the `/api/channels/x/login-status` returns
  `loggedIn:false` reason "redirected to /login" or similar. Re-run
  `bun scripts/login-x.ts`.

### Gate semantics

- Pipeline = `posts` or `replies`. Mode = `draft_only` (UI/CLI hand-off
  only, never publishes) | `approval` (Telegram round-trip) |
  `auto_post` (immediate publish through validate+caps+sender).
- `/x-likes/drafts` approve route **always defaults to
  `draft_only`** unless caller sends `priority:"now"`
  (`drafts/route.ts:260`). This is the override the original PR #34
  used so the UI "Post" button wouldn't re-prompt via Telegram on
  top of an already-approved draft. **It also means VOICE drafts
  never publish without an explicit `priority:"now"` or a mode flip
  on the `posts` pipeline.** Verify the UI's intended behaviour with
  the operator.
- Pause kill switch lives in `paused.json`. Fail-CLOSED: malformed
  file = treat as paused (`mode.ts:94-100`).
- Daily caps roll over at UTC midnight (`gate.ts:637-642`).
- `sent.jsonl` is a journal — same id can appear as `sending` then
  `sent` (or `error` on retry). Always dedupe via
  `collapseJournalById` (`gate.ts:726-751`) before counting.

### Pacer interaction

- Outbound to X never goes through the generic pacer (`lib/pacer/`)
  — the X gate IS the pacer for this channel. The pacer is for
  email/leads/ai-prompt outbound.
- `withQueueLock("x", …)` (`lib/pacer/queue.ts`) is shared between
  the gate and any direct `/api/channels/x/queue` callers; it's the
  per-channel mutex on `queue.jsonl`.

### Auth / CSRF

- All `/api/x-likes/*` and `/api/channels/x/*` routes call
  `requireRouteAuth` (or `withRouteAuth`). Cookie-session-based;
  same-origin Origin header is the CSRF defence.
- Dev mode: `OPENCLAW_LOCAL_TRUSTED=true` (set by
  `npm run dev`) auto-issues a session cookie at boot.
- Rate limit on `/api/x-likes/run`: 2 invocations / 60s per
  principal (`run/route.ts:60-62`).

### Module-load env reads

- `env.LAMBDA_BASE_URL` (`env.ts:129`) is computed at module-import
  time. Restart the dashboard after seeding the keychain.
- `env.LAMBDA_API_KEY` (`env.ts:134`) ditto for the constant; use
  `getLambdaApiKey()` (`env.ts:92`) for lazy reads. The h100 client
  uses BOTH: lazy for apiKey, constant for baseURL (asymmetric
  — `h100-client.ts:60-65`). **This is the biggest single
  papercut a contractor will hit.**

---

## Suggested order of attack for the contractor

1. **Get Lambda working.** Without it nothing in VOICE generates.
   Seed keychain `LAMBDA_BASE_URL`+`LAMBDA_API_KEY`, restart, hit
   `/models` endpoint with curl, then `POST /api/x-likes/run
   {action:"generate-drafts",n:1,force:true}` and confirm a draft
   lands in `drafts.jsonl`. *(Est: 30 min, mostly waiting on the
   H100 to spin up.)*
2. **Bootstrap the X Playwright profile.** `bun scripts/login-x.ts`
   on a fresh `~/.openclaw/dashboard/playwright/x-profile/`. Confirm
   `GET /api/channels/x/login-status` returns `loggedIn:true`. *(20
   min, includes 2FA.)*
3. **Wire the scheduler.** `POST /api/flows/automations` enabling
   `x_likes_poll` (cron `0 */6 * * *`) and `x_drafts_generate`
   (cron `0 6 * * *`). Verify the scheduler picks them up
   (`scheduler.ts` ticks every minute). *(15 min.)*
4. **Decide on VoiceSection orphan.** Pre-flight question for
   the operator: delete or remount? Don't ship the codebase with a dead
   100-LOC component + tests.
5. **End-to-end smoke (draft_only):** scrape likes → KB →
   generate-drafts → click "Post" in UI → row lands `approved` in
   `drafts.jsonl` and `queued` in
   `~/.openclaw/dashboard/channels/x/queue.jsonl` (because default
   mode is `draft_only`). Confirm nothing publishes.
6. **End-to-end smoke (real publish, browser sender):**
   `POST /api/channels/x/mode {"pipeline":"posts","mode":"auto_post"}`
   then approve a pending draft with `priority:"now"`. Confirm a
   real tweet appears on x.com, `postedUrl` is recorded, daily-cap
   accounting increments. **Caution: this is destructive — coordinate
   with the operator first.**
7. **Stress-test the four big risk areas (in this order):**
   a. cross-process locks (run two `npm run dev` against same `~/.openclaw`),
   b. concurrent approve race on one draft,
   c. cold-start full scrape with 5k likes,
   d. settings.json corruption + recovery flow.
8. **Sweep the "What's broken / unfinished" lists above** and file
   bugs against any that the contractor can independently verify.
9. **Then and only then** start patching anything beyond keychain
   bring-up.

---

## Appendix — quick reference

### File hot list (X + VOICE only)

```
dashboard/src/app/x/page.tsx
dashboard/src/app/api/x-likes/{drafts,kb,run,settings}/route.ts
dashboard/src/app/api/channels/x/{draft,login-status,mode,post-delete,reply,status,topics}/route.ts
dashboard/src/lib/x-likes/{scraper,store,filters,h100-client,flows,types}.ts
dashboard/src/lib/x/{gate,mode,rules,oembed,x-selectors,playwright-driver-x,replies-flow,replies,locks,voice,state,codepoint-length,generate,post-prompts,mention-scraper}.ts
dashboard/src/lib/flows/{registry,scheduler,automations-config}.ts
dashboard/src/lib/env.ts
dashboard/src/components/channels/VoiceSection.tsx        # orphan
dashboard/src/components/channels/XPageClient.tsx
dashboard/src/components/channels/x/{XTabsNav,KnowledgeBaseTab,PostingQueueTab,RepliesTab,DraftCard,KbCard,ReplyCard}.tsx
dashboard/scripts/login-x.ts
```

### Required env / Keychain secrets summary

| Account | Where used | Required for | Default |
|---|---|---|---|
| `LAMBDA_BASE_URL` | `env.ts:129` | VOICE generate | `""` (BROKEN — must set) |
| `LAMBDA_API_KEY` | `env.ts:134`, `getLambdaApiKey()` `env.ts:92` | VOICE generate | `""` (BROKEN — must set) |
| `LAMBDA_MODEL` | `env.ts:135` | VOICE generate | `Qwen/Qwen2.5-72B-Instruct-AWQ` |
| `OPENCLAW_TOKEN` | `route-auth.ts` | Cookie signing | random per-process (OK for dev) |
| `OPENCLAW_LOCAL_TRUSTED` | proxy.ts | Dev auto-cookie | `true` in `npm run dev` |
| `APPROVAL_BRIDGE_TOKEN` | bridge | Approval mode only | auto-generated by install scripts |
| `X_SENDER` (env only) | `gate.ts:267` | Override mode.json sender | unset → use mode.json |

Resolution order in code (`env.ts:15-17`, `secrets.ts`):
`process.env.<NAME>` → Keychain (service `openclaw-dashboard`,
account = var name) → `~/.openclaw/openclaw.json`
`models.providers.lambda.{baseUrl,apiKey,models[0].id}` for the
Lambda triplet.

Write a secret with:
```bash
security add-generic-password -U -s openclaw-dashboard -a <ACCOUNT> -w '<value>'
```

Read with:
```bash
security find-generic-password -s openclaw-dashboard -a <ACCOUNT> -w
```

### Useful curl recipes

```bash
# Acquire session cookie (dev mode):
curl -i 'http://127.0.0.1:18790/api/health'   # response sets cookie

# Force-enable a scheduler flow:
curl -X POST 'http://127.0.0.1:18790/api/flows/automations' \
  -H 'content-type: application/json' --cookie '…' \
  -d '{"name":"x_likes_poll","enabled":true,"cron":"0 */6 * * *","args":{}}'

# Trigger generate-drafts manually (use force to bypass the "queue full" skip):
curl -X POST 'http://127.0.0.1:18790/api/x-likes/run' \
  -H 'content-type: application/json' --cookie '…' \
  -d '{"action":"generate-drafts","n":5,"force":true}'

# Approve a draft and force immediate publish:
curl -X POST 'http://127.0.0.1:18790/api/x-likes/drafts' \
  -H 'content-type: application/json' --cookie '…' \
  -d '{"id":"01H…","action":"approve","priority":"now"}'
```

---

End of handoff. When in doubt, **always re-read
`dashboard/src/lib/env.ts`, `dashboard/src/lib/x-likes/flows.ts`,
and `dashboard/src/lib/x/gate.ts`** — they are the load-bearing
files for everything in this lane.
