# x-outbound

X (Twitter) outbound automation: a voice-aware draft generator, mode
gates that decide between draft-only / approval / auto-post, a Postiz
REST client to actually publish, a manual-reply pipeline, and Telegram
`/x-*` commands so the operator can drive everything from a phone.

The branch also ships a 168-finding bug audit (5 agents, non-overlapping
codebase areas) and ~93 fixes across 6 commit waves: critical → high →
medium batches 1-3 → medium+low batch 4. See
[bug-fix-waves.md](./bug-fix-waves.md) for the per-wave detail.

## What it does

### Draft generation pipeline

- **Voice corpus + rules + dynamic few-shot** — `lib/x/voice.ts`,
  `lib/x/rules.ts`, `lib/x/post-prompts.ts`. The voice corpus is a JSONL
  of past liked-tone tweets the operator has personally vetted; the
  generator picks K nearest neighbours by topic embedding and includes
  them as few-shot examples.
- **Validation rules** — `lib/x/rules.ts`. Length, no banned phrases, no
  bare URLs without context, etc. A draft that fails validation is
  flagged as `validation_failed` and the gate refuses to send.
- **Generation** — `lib/x/generate.ts`. Packs the system prompt + voice
  corpus + topic + recent timeline → Bedrock → returns a candidate.

### Mode gates

The X outbound surface has three modes per pipeline (post / reply):

| Mode | Behaviour |
|---|---|
| `draft_only` | Generates the draft, queues it, returns to operator for manual review. **Default for both pipelines.** |
| `approval` | Generates the draft, returns immediately with `pending_approval`, drives the existing `approval-bridge` daemon to send a Telegram approval prompt. On `/approve` → posts via Postiz. On `/deny` → kept as a draft. |
| `auto_post` | Validates + checks daily caps + posts directly via Postiz with no human in the loop. |

Daily caps default to **3 posts** + **1 reply per target** to stay
well under any reasonable per-day rate limit. Source:
`lib/x/gate.ts`, `lib/x/mode.ts`.

### Postiz integration

- `lib/channels/x.ts` — REST client for a self-hosted Postiz instance
  (defaults to `http://127.0.0.1:5000`).
- `POSTIZ_X_INTEGRATION_ID` env override pins a specific X account when
  multiple are connected.
- `POSTIZ_AUTH_SCHEME=bearer` for Postiz versions that require
  `Authorization: Bearer …`.

### Browser sender (no paid API)

A second X sender drives a real, logged-in Chromium session against
x.com — no Postiz, no API key, no per-post fees. Posts go from the
operator's actual X account.

| Piece | Path |
|---|---|
| Channel sender | [`dashboard/src/lib/channels/x-browser.ts`](../../../dashboard/src/lib/channels/x-browser.ts) |
| Persistent-context driver | [`dashboard/src/lib/x/playwright-driver-x.ts`](../../../dashboard/src/lib/x/playwright-driver-x.ts) |
| Centralized DOM selectors | [`dashboard/src/lib/x/x-selectors.ts`](../../../dashboard/src/lib/x/x-selectors.ts) |
| Login bootstrap script | [`dashboard/scripts/login-x.ts`](../../../dashboard/scripts/login-x.ts) |
| Login-status route | [`dashboard/src/app/api/channels/x/login-status/route.ts`](../../../dashboard/src/app/api/channels/x/login-status/route.ts) |

#### How it picks a sender

`enqueueAndRoute()` resolves the vendor at enqueue time and stamps it on
the queue item. Precedence (highest first):

1. Explicit `vendor` passed by the caller.
2. `process.env.X_SENDER` — useful for forcing one sender for a single
   boot during debugging.
3. `mode.activeSender` — operator-flippable persistent setting.
4. Default `"postiz"`.

In-flight queue items keep their stamped vendor. `/x-sender browser` only
affects future drafts; an already-queued item routed for Postiz won't
suddenly switch when the flip happens.

#### One-time login bootstrap

```bash
cd dashboard
bun x:login
# (opens Chromium headed → you sign in with 2FA / passkey →
#  script detects /home, persists cookies, exits)
```

The session lives in `~/.openclaw/dashboard/playwright/x-profile/`.
After this single bootstrap, every future send (headless, no UI) uses
the same profile. No `X_API_KEY` needed.

#### Flipping senders from Telegram

```
/x-status                # shows active sender + readiness for both
/x-sender                # same as above
/x-sender browser        # flip (refuses if profile not bootstrapped)
/x-sender postiz         # flip back to the paid API
```

#### Failure surfaces

- Selector timeouts dump a screenshot to
  `~/.openclaw/dashboard/playwright/x-failures/<ts>-<label>.png` and
  return `error: "..."`. The queue item ends up in `queue.jsonl` with
  status `error`.
- A logged-out profile returns `error: "not_logged_in"`. Re-run
  `bun x:login` to refresh.
- All gates (mode, pause, daily caps, rules, locks) apply unchanged —
  the browser sender is one branch of the same `runAutoPost` path.

### Manual reply pipeline

- `lib/x/oembed.ts` — oembed lookup (with multi-paragraph + entity
  decoding) for fetching the parent tweet text.
- `app/api/channels/x/reply/route.ts` — operator-driven reply: takes a
  target tweet URL, fetches the original via oembed, generates a reply
  candidate, gates it.
- No automatic reply pipeline yet — the X-API-Basic vs XActions
  decision is open (deferred follow-up).

### Telegram `/x-*` commands

Wired into the bridge's dispatcher (`approval-bridge/src/x-commands.ts`):

| Command | What it does |
|---|---|
| `/x-help` | List every X command |
| `/x-status` | Current modes + queue depths + caps remaining |
| `/x-post <text>` | Queue a draft (or post / await approval, depending on mode) |
| `/x-reply <url>` | Reply candidate for a tweet URL |
| `/x-mode posts <draft_only\|approval\|auto_post>` | Flip post pipeline mode |
| `/x-mode replies <draft_only\|approval\|auto_post>` | Flip reply pipeline mode |
| `/x-sender [postiz\|browser]` | Show or flip the active sender (Postiz API vs headless browser) |
| `/x-pause` | Pause both pipelines (draft generation continues but sends are refused) |
| `/x-resume` | Un-pause |

### Atomic queue + per-resource locks

`lib/x/locks.ts` adds an async mutex keyed by post id, plus
`atomicWriteFile` (tmp+rename). Combined with the `gate.ts`'s
`gatedSendExistingItem`, this means a send-already-queued click can't
race with the cron tick or a manual `/x-post` to double-post.

The `app/api/channels/[channel]/queue/route.ts` PATCH handler (extended
during consolidation) now routes X→Postiz sends through
`gatedSendExistingItem` so manual UI clicks honour the kill switch /
mode gates / daily caps; the previous code path bypassed them entirely.

## What rode along: 168-finding bug audit

`BUG_AUDIT.md` (originally at the branch root, now consolidated in the
combined audit file at the repo root) lists 168 findings:

- **Critical (1):** hardcoded production secrets in `env.ts` defaults
  removed.
- **High (22):** auth gates on every mutating route, /api/file realpath
  against symlink-traversal, claude cwd allow-list, MarkdownV1 escape
  failure (`sendPlainMessage`), watcher pasteReply re-verifies window
  hash before pasting + sanitizes vision-supplied text, X queue atomic
  writes + per-resource locks, approval mode no longer hangs the HTTP
  request, reply URL host validation, legacy queue PATCH for X routed
  through the gate (no more bypass of pause / mode / rules / caps).
- **Medium (~58):** see [bug-fix-waves.md](./bug-fix-waves.md).
- **Low (~12):** TopBar titleFor mapped routes + tail-derived fallback,
  KGSearchResultsPane composite key, approval-bridge ensureMirrorOnBoot
  truthy parsing.

## Files of interest

| Path | What it is |
|---|---|
| [`dashboard/src/lib/x/voice.ts`][v] | Voice corpus loader + topic-embedding nearest neighbours |
| [`dashboard/src/lib/x/rules.ts`][r] | Validation rules |
| [`dashboard/src/lib/x/generate.ts`][g] | Bedrock-driven draft generator |
| [`dashboard/src/lib/x/gate.ts`][gt] | `gatedSend*` — mode + caps + lock + Postiz |
| [`dashboard/src/lib/x/mode.ts`][m] | Mode persistence |
| [`dashboard/src/lib/x/oembed.ts`][o] | oembed lookup for reply contexts |
| [`dashboard/src/lib/x/post-prompts.ts`][pp] | Prompt templates |
| [`dashboard/src/lib/x/locks.ts`][lk] | Per-key async mutex + atomic writes |
| [`dashboard/src/lib/channels/x.ts`][cx] | Postiz REST client |
| [`dashboard/src/lib/channels/x-browser.ts`][cxb] | Headless browser sender (no paid API) |
| [`dashboard/src/lib/x/playwright-driver-x.ts`][pwx] | Persistent-context Playwright driver for x.com |
| [`dashboard/src/lib/x/x-selectors.ts`][xsel] | Centralized x.com DOM selectors |
| [`dashboard/scripts/login-x.ts`][xlogin] | Headed login bootstrap (`bun x:login`) |
| [`dashboard/src/app/api/channels/x/cron/post/route.ts`][cp] | Cron-driven post tick |
| [`dashboard/src/app/api/channels/x/reply/route.ts`][cr] | Manual reply route |
| [`dashboard/src/app/api/channels/x/{mode,status,topics}/route.ts`][cs] | Mode flip / status / topic CRUD |
| [`approval-bridge/src/x-commands.ts`][xc] | Telegram `/x-*` handlers |

[v]: ../../../dashboard/src/lib/x/voice.ts
[r]: ../../../dashboard/src/lib/x/rules.ts
[g]: ../../../dashboard/src/lib/x/generate.ts
[gt]: ../../../dashboard/src/lib/x/gate.ts
[m]: ../../../dashboard/src/lib/x/mode.ts
[o]: ../../../dashboard/src/lib/x/oembed.ts
[pp]: ../../../dashboard/src/lib/x/post-prompts.ts
[lk]: ../../../dashboard/src/lib/x/locks.ts
[cx]: ../../../dashboard/src/lib/channels/x.ts
[cxb]: ../../../dashboard/src/lib/channels/x-browser.ts
[pwx]: ../../../dashboard/src/lib/x/playwright-driver-x.ts
[xsel]: ../../../dashboard/src/lib/x/x-selectors.ts
[xlogin]: ../../../dashboard/scripts/login-x.ts
[cp]: ../../../dashboard/src/app/api/channels/x/cron/post/route.ts
[cr]: ../../../dashboard/src/app/api/channels/x/reply/route.ts
[cs]: ../../../dashboard/src/app/api/channels/x/status/route.ts
[xc]: ../../../approval-bridge/src/x-commands.ts

## See also

- [testing.md](./testing.md) — vitest / curl / Telegram smoke
- [workflows.md](./workflows.md) — full operator-facing flows
- [bug-fix-waves.md](./bug-fix-waves.md) — the 6 fix waves + still-open follow-ups
