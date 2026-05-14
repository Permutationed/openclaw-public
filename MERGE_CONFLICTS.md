# Merge Conflicts Log — <owner>/consolidate-features

Tracks every conflict surfaced while merging the 4 feature branches into
`<owner>/consolidate-features` via the working branch
`<owner>/merge-features`.

Conflict policy: **prefer the more thorough fix per file**. Every collision
is recorded here so the final reviewer can audit which side won and why.

Merge order: `investigate-features → app-janitor → li-outbound → x-outbound → origin/main (PR #7 catch-up)`

---

## investigate-features

15 conflicts, **all resolved by taking theirs (investigate-features)**. Each
incoming change was either a strict superset of HEAD or contained a clearly
more thorough fix. Verified with `tsc --noEmit` (dashboard + bridge clean) and
`vitest run` (67/67 in approval-bridge).

| File | HEAD (consolidate-features) | Theirs (investigate-features) | Resolution |
|---|---|---|---|
| `approval-bridge/package.json` | base scripts | adds `test`, `test:watch`, `typecheck`; vitest devdep | theirs |
| `approval-bridge/package-lock.json` | base | adds vitest entries | theirs |
| `approval-bridge/src/config.ts` | base | `OPENCLAW_DB_PATH` env override + free-text Telegram intake knobs (`DASHBOARD_BASE_URL`, `TELEGRAM_DEFAULT_BRAIN`, allowed-chat-ids gate, etc.) | theirs |
| `approval-bridge/src/db.ts` | base | adds `chat_sessions` table + `getChatSession` / `upsertChatSession` / `setChatBrain` / `forgetChatSession` helpers | theirs |
| `approval-bridge/src/telegram.ts` | hardcoded `parse_mode: "Markdown"` | `SendMessageOptions.parseMode` (null = raw) + `sendChatAction` for typing heartbeat | theirs |
| `approval-bridge/src/telegram-loop.ts` | minimal command dispatcher | extracted pure `dispatchUpdate()`, free-text fallthrough to chat brain, `/brain`, `/reset`, `/session`, `/forget` | theirs |
| `dashboard/src/app/api/chat/route.ts` | older Conductor stub descriptions; no self-management tools | cwd-resolution for `puppet_conductor.repoPath`; full Conductor descriptions; new `memory_status` / `reduce_memory` / `restart_dashboard` / `audit_services` / `disable_service` / `enable_service` / `gbrain_repair` tools + dispatcher cases | theirs (HEAD's cases are a subset of theirs) |
| `dashboard/src/app/api/kg/stats/route.ts` | spawns `gbrain stats` per request | `getGbrainStatsCached()` (10 s TTL) + last-good fallback | theirs |
| `dashboard/src/app/api/system/route.ts` (add/add) | inline RSS/heap snapshot, naive `(total - free) / total` | adds V8 `heap_size_limit`, Darwin-aware `vm_stat` "available" parse + 5 s cache, `pressurePct` | theirs |
| `dashboard/src/app/page.tsx` | inline event-scan to count today's sessions | `getAudit().countDistinctSessionsSince()` helper + `memoryKpis` panel (pages/embedded/links/tags) | theirs |
| `dashboard/src/app/settings/page.tsx` | `spawnGbrain(["stats"])` per render | `getGbrainStatsCached()` | theirs |
| `dashboard/src/components/MemoryCard.tsx` (add/add) | bars heap against `heapTotal`, system against raw `usedPct` | bars heap against `heap_size_limit`, system against `pressurePct` from vm_stat | theirs |
| `dashboard/src/lib/gbrain.ts` | unsynchronized spawns | adds process-global `withGbrainLock` mutex (PGLite single-writer) + `getGbrainStatsCached` (10 s TTL) + `invalidateGbrainStatsCache` | theirs |
| `dashboard/src/lib/mem0.ts` | inline spawn + parse | delegates to `getGbrainStatsCached()` | theirs |
| `dashboard/src/server/boot.ts` | fixed 5-min sweep interval + plain `console.warn` on failure | exponential backoff on transient PGLite errors (5 m → 30 m), one-time warn for transient class | theirs |

**Note on the import block in `chat/route.ts`:** the new imports
(`memory-control`, `services`, `launch-labels`, `parseDoctor` /
`invalidateGbrainStatsCache` from `gbrain`) reference files that came in via
this merge; HEAD's version of `chat/route.ts` predated those modules.

## app-janitor

**No conflicts.** Auto-merged with the 'ort' strategy. New files only:

- `dashboard/src/lib/app-janitor.ts` (`tickJanitor`, `startJanitor`, etc.)
- `dashboard/src/app/api/actions/app-janitor/route.ts`
- `dashboard/src/lib/request-auth.ts`
- additive edits to `dashboard/src/app/api/chat/route.ts` (new `app_janitor` tool + dispatcher case) and `dashboard/src/server/boot.ts` (call `startJanitor()` after the flow scheduler)
- branch ships `BUG_AUDIT.md` / `FIX_AUDIT.md` at repo root (artifact of the multi-agent audit; will be triaged in Phase 3 — anything still actionable is re-exported to `docs/features/<branch>/bug-fix-waves.md`)

`tsc --noEmit` clean post-merge.

## li-outbound

4 conflicts. Most of the merge auto-applied (228-file changeset is mostly
additive — LinkedIn outbound feature, helpers, tests). The 4 conflicts:

| File | HEAD (post investigate-features) | Theirs (li-outbound) | Resolution |
|---|---|---|---|
| `BUG_AUDIT.md` (add/add) | app-janitor's 231-finding T1..T10 audit | li-outbound's 63-finding 5-stream audit | concatenated both with `## Section A` / `## Section B` headers + a Phase-3 disposition note (will be triaged into per-feature `bug-fix-waves.md` and the combined file deleted) |
| `FIX_AUDIT.md` (add/add) | app-janitor's fix status | li-outbound's per-bug fix status | same: concatenated with section headers |
| `approval-bridge/src/telegram-loop.ts` | refactored to `dispatchUpdate(u)` (free-text intake / `/brain` / `/reset` / `/session` / `/forget` cases live there) | inline switch + per-update ack-after-process (BUG #26 fix) | **integrated**: kept `dispatchUpdate()` API and wrapped the call in the same per-update try/catch + `ackProcessedUpdate(u.update_id)` pattern from theirs. Result: free-text intake from investigate-features + ack-after-success durability from li-outbound. |
| `approval-bridge/src/telegram.ts` | `parseMode` option, default `"Markdown"`, `sendChatAction` heartbeat | drops parse_mode entirely; adds `escapeMarkdownV2` helper; updates `sendPhoto` caption to skip parse_mode (BUG #25 fix) | **integrated**: kept HEAD's `parseMode` option + `sendChatAction`; pulled in li-outbound's `escapeMarkdownV2` helper; threaded `SendMessageOptions` into `sendPhoto` so callers can opt out of Markdown for captions; **patched** `approval-bridge/src/server.ts` `notifyTelegramOfNew` to pass `parseMode: null` for `sendMessage` and `sendPhoto`, since that caption embeds `row.prompt` / `row.context` / `row.agent` (the actual BUG #25 trigger). Bot-controlled help text in `telegram-loop.ts` keeps Markdown by default. |

Verification post-resolution:
- `cd approval-bridge && bunx tsc --noEmit` — 0 errors
- `cd approval-bridge && bun run test` — 67/67 (sse, telegram-loop, db-chat-sessions, telegram-chat)
- `cd dashboard && bunx tsc --noEmit` — 0 errors
- `cd dashboard && bun test src` — 69/69 (codex-headless, file-lock, route-auth, safe-num, utils, campaigns/targets, linkedin-bot/cooldown, linkedin-bot/inbox, linkedin-bot/sender-lock, flows/cron-expr)

## x-outbound

19 conflicts — the highest-overlap merge as expected. Resolution policy was
**prefer the more thorough fix per file**; where both branches addressed the
same bug with different mechanisms, the two fixes were integrated into a
single coherent design. Verified post-merge with `tsc --noEmit` (0 errors,
both projects), `cd approval-bridge && bun run test` (70/70 across 4 files
— 3 new test cases added to cover the new chat-binding rule and a regression
that surfaced when the auto-register-on-anything semantics changed), and
`cd dashboard && bun test src` (69/69 across 10 files).

### Approval-bridge files

| File | HEAD (post li-outbound) | Theirs (x-outbound) | Resolution |
|---|---|---|---|
| `config.ts` | `AUTH_TOKEN: envOrKeychain("APPROVAL_BRIDGE_TOKEN")`; loopback fallback | `APPROVAL_BRIDGE_TOKEN` (same secret, clearer name) + `DASHBOARD_BASE` knob | **integrated**: kept `APPROVAL_BRIDGE_TOKEN` name (matches keychain account), dropped `DASHBOARD_BASE` (duplicative — investigate-features already added `DASHBOARD_BASE_URL`), patched `x-commands.ts` to read `DASHBOARD_BASE_URL` so x-outbound's REST callbacks land on the same config knob the chat bridge uses. |
| `server.ts` (3 blocks) | `sendMessage(..., { parseMode: null })` for approval notify; `isAuthorized()` with loopback fallback when token unset | `sendPlainMessage` helper (different shape); `checkBridgeAuth()` with timing-safe compare + `x-openclaw-token` support, fails closed at 503 when token unset | **integrated**: dropped the `sendPlainMessage` helper (`sendMessage(..., { parseMode: null })` covers the same ground without adding API surface); dropped `isAuthorized` in favour of `checkBridgeAuth` (timing-safe, loopback fallback removed because a 127.0.0.1 daemon is still reachable from every other user-mode process); auth gate now applies to **every** non-`/health` path so read-only GETs (`/approval/<id>`, `/approvals`, `/approval/wait/<id>`) don't leak pending approval metadata. |
| `slack-mirror.ts` | `bump(r3.tier)` — pure function, returns worst tier so caller assigns `lastTier` | direct `lastTier = Math.max(r1, r2, r3)` inside the function | took HEAD: pure-function variant matches the existing caller pattern (`const tier = await startScreenShare(); lastTier = tier;`). |
| `telegram.ts` (2 blocks) | peek/ack pattern (BUG #26): `pollUpdates` doesn't advance cursor; `ackProcessedUpdate(id)` advances after handler success | persisted cursor in keychain (`TELEGRAM_LAST_UPDATE_ID`) so a daemon restart doesn't replay 24 h of queued updates | **integrated**: kept the peek/ack architecture from HEAD AND made `ackProcessedUpdate` write the new cursor through `persistLastUpdateId` so the keychain cursor is bumped only after a successful handler run. Combined fix addresses both BUG #26 (handler-failure redelivery) and the launchctl-restart replay risk. |
| `telegram-loop.ts` (2 blocks) | imports from `telegram-chat.js` (free-text intake / `/brain` / `/reset` / `/session` / `/forget`); peek-then-ack loop using `dispatchUpdate` | imports from `x-commands.js` (`/x-post`, `/x-reply`, `/x-mode`, `/x-pause`, `/x-resume`, `/x-status`, `/x-help`); inline switch with auto-register-only-on-/start security check | **integrated**: kept both import sets (different modules, different commands), kept the peek/ack loop wrapping `dispatchUpdate`, **moved** the auto-register-only-on-`/start`/`/register` security check into `dispatchUpdate` (where it gates every command path including free-text intake), and added the seven `x-*` cases to the `dispatchUpdate` switch. The vitest harness was updated: 3 new test cases (`free text from un-bound chat is rejected`, `/register from an un-bound chat binds it`, `/start from an un-bound chat binds it`, `messages from a chat other than the bound one are dropped silently`); the previous `auto-registers chat on first message` test was repurposed to assert the new — more secure — behaviour. The `getChatId` mock default was changed to `"42"` (matching `update()`'s default `chatId`) so the existing 25 regression tests continue to exercise a bound-chat code path without each test having to pre-register. |

### Dashboard files

| File | HEAD (post li-outbound) | Theirs (x-outbound) | Resolution |
|---|---|---|---|
| `app/api/actions/claude/route.ts` | `requireRouteAuth` (Origin allowlist OR Bearer) | `checkAuth` (Bearer only, fails closed) + cwd allowlist via `CWD_ALLOWED_PREFIXES` | **integrated**: kept `requireRouteAuth` (browser UI calls work without manual token plumbing), pulled in x-outbound's cwd allowlist (real security improvement). |
| `app/api/actions/git/route.ts` | `requireRouteAuth` | `checkAuth` + `sanitizePaths` (rejects `-`-prefixed and NUL-bearing entries, passes via `--`) | **integrated**: kept `requireRouteAuth`, pulled in `sanitizePaths` + `--` separator. |
| `app/api/channels/[channel]/queue/route.ts` (4 blocks) | `requireRouteAuth` on PATCH; per-channel mutex (BUG #23); BUG #22 strict action validation; remove-before-vendor-IO pattern | `checkAuth` on POST + PATCH; X→Postiz routed through `gatedSendExistingItem` so pause/mode/rules/caps are honored | **integrated**: rewrote the route end-to-end. Auth is `requireRouteAuth` on both POST and PATCH; PATCH wraps everything in `withChannelQueueLock`; action validation runs before the lock; `delete` and Telegram `send` use HEAD's atomic remove-then-vendor-IO pattern; **X-vendor `send` routes through `gatedSendExistingItem` instead of going through the local rewrite path** so the X kill-switch / mode gates / daily caps from `dashboard/src/lib/x/gate.ts` are not bypassed by manual UI clicks. |
| `app/api/file/route.ts` (3 blocks) | BUG #14 fix: realpath-then-allowlist (single check) + `requireRouteAuth` not on GET | `checkAuth` on GET + double-check (allowlist before realpath, then realpath, then re-check) | **integrated**: realpath-then-allowlist (li-outbound's cleaner shape), added `requireRouteAuth` to GET so screenshots/logs aren't world-readable from any local browser tab. |
| `app/api/notify/route.ts` | `requireRouteAuth` | `checkAuth` | took `requireRouteAuth`. |
| `app/api/chat/history/route.ts` | `parseFiniteInt` from `@/lib/safe-num` (BUG #56 NaN clamp) | `safeNumber` from `@/lib/utils` (same intent) | took `parseFiniteInt` (truncates floats to int — SQLite `LIMIT ?` always gets an integer). Note: `safeNumber` in `utils.ts` is now unused-by-route-handlers but still referenced from elsewhere → see `CLEANUP_TODOS.md` if any survives. |
| `app/api/system/history/route.ts` | `parseFiniteInt` (BUG #40) | `safeNumber` | same — took `parseFiniteInt`. |
| `app/knowledge/page.tsx` (3 blocks) | sequence number (`fetchSeqRef`) — late responses checked against `myId` | `AbortController` — late fetches actually cancelled (saves Lambda cost) | took theirs: AbortController is strictly stronger (cancels in-flight network, not just discards result), plus theirs adds an unmount-cleanup `useEffect`. |
| `app/voice/page.tsx` | adds `inFlightRef` / `requestIdRef` / `abortRef` + abort-on-unmount effect (BUG #50 race) | adds focus-on-mount comment explaining the auto-merged `useEffect` | merged: kept HEAD's race-fix + collapsed theirs's comment into the focus `useEffect`. |
| `components/EntityDrawer.tsx` (2 blocks) | terse `if (!aborted) setX()` form + BUG #52 comment | reversed `if (aborted) return;` form + longer comment | took HEAD's terse form, merged the two comments into a single citation that names both audits. |
| `lib/approval-bridge.ts` | BUG #43 outer-timeout AbortController | adds `bridgeAuthHeaders()` to the long-poll fetch | merged: the long-poll fetch now passes both `signal: controller.signal` and `headers: bridgeAuthHeaders()`. |
| `lib/channels/telegram.ts` (3 blocks) | mtime-aware token cache (re-stats on every call, 30 s TTL, both null and positive results cached against current mtime) (BUG #60) | positive-only cache (60 s TTL, null not cached) | took HEAD: mtime-awareness picks up token rotation immediately AND avoids restatting under burst load. The 30 s positive TTL keeps the rotation window short. |
| `lib/chat-sessions.ts` (2 blocks) | cross-process `withFileLock` advisory lock + `atomicWrite` (tmp+rename) for rotation (BUG #34) | in-process `withSessionLock` (`Map<id, Promise>`) + `fsp.writeFile` for rotation | took HEAD: cross-process flock is strictly stronger than in-process Map (covers the dashboard + `bun run send:linkedin` CLI case where both processes write to the same session); atomic rotate prevents a crash mid-write from truncating history. |
| `lib/env.ts` (4 blocks) | `parseFiniteInt`-backed `num()` helper (BUG #58) + `DEV_OPENCLAW_TOKEN` / `DEV_LAMBDA_API_KEY` source-controlled fallbacks with a "warn, not throw" rationale | `getSecret`-backed `getOpenclawToken()` / `getLambdaApiKey()` lazy resolvers + no fallback (`process.env.X ?? ""` and `getSecret` at request time) | **integrated**: kept the `num()` helper from HEAD; **dropped** the source-controlled `DEV_OPENCLAW_TOKEN` / `DEV_LAMBDA_API_KEY` fallbacks (those are real production secrets and should never have been committed — going forward credentials come from env or keychain only); kept x-outbound's lazy `getOpenclawToken()` / `getLambdaApiKey()` for callers that need to pick up a freshly-rotated keychain value at request time. The previously-leaked secrets must still be rotated (logged in `CLEANUP_TODOS.md`). |

### Auxiliary changes outside the conflict markers

- **Migrated 4 x-outbound-only routes from `checkAuth` → `requireRouteAuth`** so the auth posture is uniform across the dashboard: `app/api/channels/[channel]/draft/route.ts`, `app/api/channels/x/{mode,reply,topics}/route.ts`. **Deleted `dashboard/src/lib/auth-gate.ts`** (zero remaining callers).
- **Fixed `dashboard/src/lib/flows/cron-expr.ts`** — auto-merge produced a logic bug where step `0` was silently skipped via a `NaN; continue` path before the `BUG #18` throw could fire. Removed the dead NaN branch so the throw is the only reachable path for invalid steps. The `parseCron (BUG #18) > rejects step 0` test now passes.
- **Updated `approval-bridge/test/telegram-loop.test.ts`** to reflect the new chat-binding security rule (3 new tests + tightened existing ones, mock `getChatId` default changed from `"12345"` → `"42"` so the canonical `update(...)` factory hits the bound-chat path).

## origin/main catch-up (PR #7 — Slack huddle Willow voice control routing)

`b5e8aad` landed on `main` during the consolidation session (after our
working branch was created). We merged `origin/main` last so the final
PR doesn't unintentionally revert that work.

8 conflicts:

| File | HEAD (consolidation) | Theirs (origin/main / PR #7) | Resolution |
|---|---|---|---|
| `approval-bridge/package.json` | adds `typecheck` script + `vitest@^1.6.0` | bumps to `vitest@^2.1.8` | merged: kept the `typecheck` script, took theirs's `vitest@^2.1.8` (newer; main has been tested with it). |
| `approval-bridge/package-lock.json` | locked to vitest 1.x | locked to vitest 2.x | took theirs (matches the merged package.json). |
| `approval-bridge/vitest.config.ts` (add/add) | `include: ["test/**/*.test.ts"]`, fork pool, 10 s timeouts | `include: ["src/**/*.test.ts"]`, default pool, 5 s timeouts | merged: `include: ["test/**/*.test.ts", "src/**/*.test.ts"]` so both my 4 test files under `test/` and PR #7's 6 test files under `src/` are discovered. Kept the longer timeouts and fork pool (PR #7's tests are fast and don't care; mine are slower I/O). |
| `approval-bridge/src/slack-mirror.ts` | only the small `bump(r3.tier)` BUG #63 fix | near-total rewrite for new Slack functionality (huddle navigation, channel deep-linking, voice trigger handoff, ~750 lines new) | took theirs (strict superset). The original `bump`-vs-`lastTier` logic was redone in the new shape. |
| `dashboard/src/app/api/chat/route.ts` | new memory/services/gbrain/launch-labels/app-janitor imports | no consolidation imports; PR #7 introduced a **pre-existing bug**: a duplicate `function isFailureResult` was inserted inside `POST()` without a closing brace, replacing the `body = await request.json()` declaration | merged: kept HEAD's full import block. **Fixed two pre-existing bugs in origin/main**: (1) removed the duplicate `isFailureResult` definition (it's already defined at top-level around line 1117) and (2) restored the `let body: ChatRequestBody; try { body = await request.json(); } catch { return new Response("invalid json", { status: 400 }); }` declaration that PR #7 had clobbered. Without these fixes `tsc --noEmit` errored at 1643:1 with `'}' expected` and every reference to `body` would be unresolved. |
| `dashboard/src/app/voice/page.tsx` | AbortController-based race handling + sequence id | `submittingRef` early-return + `parseSseFrame` parser export + separate `error` state + elapsed-time ticking + window-focus listener | took theirs entirely (more substantive UI improvements that have been live on main; theirs's `submittingRef` covers the same race we were fixing). |
| `dashboard/src/components/MemoryCard.tsx` | V8 `heap_size_limit`-based heap %, vm_stat-based pressure %, defensive `safeNum` coercion | simpler `heapTotalMB` heap %, raw `usedPct` system % | took theirs because the PR #7 auto-merge of `dashboard/src/app/api/system/route.ts` dropped the `heapLimitMB` / `pressurePct` fields the V8 / vm_stat variant required (auto-merge favoured PR #7's simpler `SystemSnapshot`). The V8 / vm_stat improvements are tracked in `CLEANUP_TODOS.md` for re-application as a follow-up. |
| `dashboard/src/lib/gbrain.ts` | `withGbrainLock` mutex + `getGbrainStatsCached` (10 s TTL + 30 s failure backoff) + `invalidateGbrainStatsCache` | unsynchronised spawns, no caching | took HEAD (strict superset). After resolving the conflict markers, manually re-added the missing closing `}` for `invalidateGbrainStatsCache` (lost during the conflict-region edit) and re-added the `withGbrainLock` helper definition that was inadvertently dropped above the `spawnGbrain` body. |

Auxiliary fixes during this catch-up:

- **`dashboard/src/server/boot.ts`** — added the `parkSubsystems()` exported function. Required by `dashboard/src/lib/memory-control.ts` for the `aggressive` and `restart` `reduceMemory` modes; the auto-merge with PR #7 had removed it (PR #7 doesn't import memory-control). Pulled the original implementation from the pre-merge HEAD and kept its semantics intact.

Verification post-resolution:

- `cd dashboard && bunx tsc --noEmit` — 0 errors
- `cd dashboard && bun test src` — 69 / 69 across 10 files
- `cd approval-bridge && bunx tsc --noEmit` — 0 errors
- `cd approval-bridge && bun run test` — 156 / 156 across 10 files (70 mine + 86 from PR #7's 6 new test files)
