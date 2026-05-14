# x-outbound — bug-fix waves

The x-outbound branch was developed in 6 atomic commits, one per
severity wave. Each wave was driven by `BUG_AUDIT.md` (168 findings from
5 parallel codex-rescue agents on non-overlapping codebase areas) and
followed by `tsc --noEmit` clean.

## Wave 1 — fix(critical) — 1 finding

`4dbb3e4 fix(critical): remove hardcoded secrets from env.ts; lazy keychain resolve`

- **C1** Hardcoded production secrets in `env.ts` defaults removed
  (`DEV_OPENCLAW_TOKEN`, `DEV_LAMBDA_API_KEY`). Replaced with empty
  fallbacks + lazy keychain resolution (`getOpenclawToken()` /
  `getLambdaApiKey()`) + a one-time boot warning when the env value
  is missing in production. Source-controlled credentials are gone
  from the file going forward; the leaked values should still be
  rotated on the Mac mini (tracked in [`CLEANUP_TODOS.md`](../../../CLEANUP_TODOS.md)).

## Wave 2 — fix(high) — 22 findings

`fdf37cb fix(high): close 22 high-severity findings from BUG_AUDIT.md`

Highlights:

- **H1-H4** Auth gates wired into every mutating dashboard route
  (`requireRouteAuth`-equivalent — later harmonised with
  li-outbound's `requireRouteAuth` during consolidation).
- **H5** `/api/file` realpath guard against symlink-traversal.
- **H6** `claude` cwd allow-list (`~/code`, `~/conductor`, `~/Documents`,
  `~/.openclaw`) so a brain-supplied cwd can't escape.
- **H7** MarkdownV1 escape failure → `sendPlainMessage` so an
  approval prompt can never silently fail because the user content
  contained an unbalanced `*`.
- **H8** Watcher `pasteReply` re-verifies the window hash before
  pasting + sanitizes vision-supplied text (so a hallucinated
  vision response can't paste arbitrary content into the focused
  window).
- **H9-H11** X queue atomic writes + per-resource locks + atomic
  approval-flow handoff so a crash mid-write can't leave the queue
  with a partial JSON line.
- **H12** Approval mode no longer hangs the HTTP request — returns
  `pendingApproval` immediately and drives the approval bridge async.
- **H13** Reply URL host validation (`x.com` / `twitter.com` only).
- **H14** Legacy queue PATCH for X routed through `gatedSendExistingItem`
  — no more bypass of pause / mode / rules / caps via the manual UI
  click path.

## Wave 3 — fix(medium) batch 1 — helpers + races + caches + cron + oembed + postiz

`adbde52 fix(medium): batch 1 — helpers, races, caches, cron, oembed, postiz`

Highlights:

- **M1** `safeNumber` / `tryReadJson` helpers replacing `Number(raw)`
  NaN traps. (Later harmonised onto `parseFiniteInt` from
  `safe-num.ts` during consolidation; `safeNumber` was deduped out.)
- **M2-M5** Positive-only / TTL'd caches across secrets, telegram, gh,
  gbrain, Postiz integration ID. (Telegram cache later harmonised
  onto li-outbound's mtime-aware variant during consolidation.)
- **M6** chat-sessions per-session async mutex. (Later harmonised onto
  `withFileLock` cross-process flock during consolidation.)
- **M7** automations-config atomic write + mutex.
- **M8** `runSelfCheck` Promise-valued lock so two concurrent
  `self_check` calls don't crash on a re-entered timer.
- **M9** Cron `parseField` step validation. (Later refined during
  consolidation — an auto-merge artifact between the two branches
  introduced a logic bug where `*/0` was silently `continue`-ed
  before the throw could fire; fixed in the consolidation merge.)
- **M10** mem0.addEdge directed key for KG visualisation correctness.
- **M11** Voice tokenisation + Fisher-Yates shuffle for stable
  few-shot picks.
- **M12** oembed multi-paragraph + entity decoding.
- **M13** Postiz integration ID env override (`POSTIZ_X_INTEGRATION_ID`).
- **M14** cron/post per-iteration try/catch so a single bad post
  doesn't kill the cron loop.
- **M15** gate.ts pause refuses to enqueue (no more orphan drafts
  surviving a kill-switch flip).

## Wave 4 — fix(medium) batch 2 — frontend abort + races + validation + vision

`0b0302e fix(medium): batch 2 — frontend abort, races, validation, vision`

Highlights:

- **M16** EntityDrawer flicker fix. (Later harmonised with x-outbound's
  AbortController approach during consolidation.)
- **M17** SessionTimeline e.id defensive (typed previously as required;
  was actually missing on some rows).
- **M18** `/api/health` gateway timeout + qdrant warn (no more 200
  responses while qdrant is down).
- **M19** `/api/flows/automations` defaultNotify shape validation.
- **M20** approval-bridge slack-mirror lastTier wired.
  (li-outbound did the same fix differently using `bump`; consolidation
  kept the bump variant.)
- **M21** pollUpdates lastUpdateId persisted in keychain (no replay
  after restart). (Combined with li-outbound's peek/ack pattern
  during consolidation — see `MERGE_CONFLICTS.md`.)
- **M22** KnowledgePage abort + versioning. (Harmonised with the
  AbortController approach during consolidation.)
- **M23** ChannelPage refresh versioned.
- **M24** GraphView identity-stable `graphData`.

## Wave 5 — fix(medium) batch 3 — audit FTS guard + safeIso + UTF-16 truncate

`8ef987a fix(medium): batch 3 — audit FTS guard, safeIso fail-closed, UTF-16 truncate`

Highlights:

- **M25** approval-bridge watcher `classifyImage` brace-balance JSON
  walker — handles the Bedrock-occasional case where the model emits
  `{ ... { ... } { ... }` and a naive parse picks up the wrong block.
- **M26** audit-log FTS5 prepare guard — `getAudit().init()` now
  gracefully falls back to a no-op shim if the better-sqlite3 build
  doesn't have FTS5 (was crashing the dashboard at module load).
- **M27** `safeIso` fail-closed — invalid ISO strings now throw
  instead of returning the empty string (which was getting written
  into jsonl rows and corrupting the audit log).
- **M28** `truncate` UTF-16 surrogate-aware — chunking at the 4 KB
  Telegram boundary no longer cuts a surrogate pair in half.

## Wave 6 — fix(medium+low) batch 4 — services HOME + sessions cap + outbound TOCTOU + small UX

`ea7b5c4 fix(medium+low): batch 4 — services HOME, sessions cap, outbound TOCTOU + small UX`

Highlights:

- **M29** `services.runLaunchctl` HOME fallback + `bootout` exit-113
  swallow (so a service that's already booted-out doesn't fail the
  whole audit).
- **M30** `/api/sessions` `listSessions` cap (BUG #56 / consolidation
  reconciled to use `parseFiniteInt`).
- **M31** `/api/actions/outbound` atomic mkdir TOCTOU fix.
- **L1** TopBar `titleFor` mapped routes + tail-derived fallback.
- **L2** KGSearchResultsPane composite key.
- **L3** approval-bridge `ensureMirrorOnBoot` truthy parsing.

## Deferred follow-ups

The audit's deferred items as of branch tip — see the original
`FIX_AUDIT.md` (now merged into the combined audit at the repo root)
for the full per-bug status.

**Deferred Mediums (~4):**

- chat route SSE niceties (already partially superseded by the
  investigate-features SSE parser).
- daily-caps timezone configurability — currently hard-coded UTC.
- gateway narrow-window race on a re-handshake.
- codex-puppet uuid'd tmpPath (small).
- `reduceMemory` restart-timer + spawn-error listener.

**Deferred Lows (~71):** UX polish, observability nits, one-line
mitigations. None blocks production. Most live in the combined
`BUG_AUDIT.md` "Low" section at the repo root.

## Consolidation reconciliation notes

When this branch was merged into `<owner>/consolidate-features`
during the 2026-04-30 consolidation pass, three of the above fixes
were re-shaped to harmonise with parallel li-outbound work — see
[`MERGE_CONFLICTS.md`](../../../MERGE_CONFLICTS.md) for the full audit
trail:

- **Auth gate (H1-H4)** consolidated to `requireRouteAuth` (li-outbound's
  Origin-allowlist + Bearer variant); x-outbound's `checkAuth` and
  `auth-gate.ts` removed.
- **NaN-safe parsing (M1)** consolidated to `parseFiniteInt`;
  x-outbound's `safeNumber` removed during the Phase 3 sweep.
- **Telegram cursor (M21)** integrated with li-outbound's BUG #26
  peek/ack pattern: `pollUpdates` doesn't advance, `ackProcessedUpdate`
  advances and persists to keychain.
- **Cron `*/0` rejection (M9)** repaired during consolidation — an
  auto-merge artifact between the two branches' fix shapes had
  introduced a `NaN; continue` path that bypassed the throw.
