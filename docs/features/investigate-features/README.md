# investigate-features

Branch backstory: as we audited which "investigate / drive Codex / open a
Conductor workspace" intents were actually wired end-to-end, we found two
that previously didn't work — typing into Telegram fell through with
"unknown command", and the brain advertised `puppet_conductor` /
`conductor_hotkey` / `git_op` as `Currently unavailable in this post-merge
route`. Fixing those two surfaces meant adding free-text intake in the
bridge, an SSE parser, persistent chat sessions, and a vitest harness so
every regression is now covered.

## What it adds

### 1. Free-text Telegram intake

Texting the OpenClaw bot now behaves like typing into the dashboard chat
panel: any non-slash message is forwarded to `POST /api/chat`, the SSE
stream is consumed, and the assistant reply (plus screenshots / media
extracted from `tool_result.mediaTag` / `screenshot` / `path` and `MEDIA:`
lines) is posted back to the same Telegram chat.

- Per-Telegram-chat session continuity via a new `chat_sessions` SQLite
  table (`telegram_chat_id` → `openclaw_session_id`, `brain`).
- Per-chatId mutex (`inflight: Map<number, Promise<void>>`) so two fast
  messages don't interleave on the brain.
- Typing-action heartbeat (`sendChatAction("typing")` on a 4 s interval)
  covers long tool runs.
- New commands: `/reset` (or `/new`), `/brain bedrock|qwen`, `/session`,
  `/forget`. Existing approval surface (`/approve`, `/deny`, `/screenshot`,
  `/list`, `/history`, `/register`, bare-word aliases) is untouched.

### 2. `puppet_conductor` activated

The chat brain's `puppet_conductor` and `conductor_hotkey` tools were
already wired against the verified `conductor://` deep link in
`route.ts:945-1012` and `lib/conductor-puppet.ts`, but their tool
*descriptions* still said `Currently unavailable in this post-merge route`,
so the brain never picked them. The descriptions were rewritten to
accurately describe the deep link + worktree creation + hotkey behaviour,
and a Conductor routing block was added to `SYSTEM_PROMPT` listing the
documented hotkeys (`cmd,shift,p` → create PR, etc.) and instructing the
brain to use Conductor only on explicit ask (so `run_claude_code` stays
the default).

`git_op` got the same treatment — its description previously said
`Currently unavailable…` and is now an accurate description of the
`/api/actions/git` route's `status / diff / log / commit / push / pull`
verbs.

### 3. Vitest harness for `approval-bridge`

Brand-new test infrastructure for the bridge:

- `approval-bridge/vitest.config.ts`, `tsconfig.test.json`
- `approval-bridge/test/sse.test.ts` — 10 cases covering the SSE parser
  (multi-event frames, partial frames, empty data lines, the dashboard's
  exact `data: {...}\n\n` shape).
- `approval-bridge/test/db-chat-sessions.test.ts` — 10 cases covering
  `getChatSession` / `upsertChatSession` / `setChatBrain` /
  `forgetChatSession` against a temp SQLite DB.
- `approval-bridge/test/telegram-chat.test.ts` — 22 cases covering the
  routing logic, history loading, media extraction, allowlist gate,
  per-chat mutex.
- `approval-bridge/test/telegram-loop.test.ts` — 28 cases (3 added during
  consolidation) covering `parseCommand`, `dispatchUpdate`, and the
  chat-binding security rules.

Total: **70 tests across 4 files**, all green.

### 4. Manual-smoke runbooks

- `approval-bridge/MANUAL_SMOKE.md` — 19 Telegram round-trip checks +
  6 approvals regression checks.
- `dashboard/MANUAL_SMOKE_CONDUCTOR.md` — verify each Conductor hotkey
  combo, run "make a one-line README PR for openclaw via conductor"
  from Telegram.

## Files of interest

| Path | What it does |
|---|---|
| [`approval-bridge/src/sse.ts`][sse] | Minimal SSE parser scoped to the dashboard's frame schema (verified against `route.ts:514-517`) |
| [`approval-bridge/src/telegram-chat.ts`][chat] | Chat bridge: history from `~/.openclaw/chat-sessions/<sid>.jsonl`, POST to dashboard, SSE consumer, media extraction with regex fallback for the 1200-char `tool_result.result` clip horizon, 4000-char chunking under Telegram's 4096 limit, `parseMode: null` for raw brain output, optional `OPENCLAW_TELEGRAM_ALLOWED_CHAT_IDS` allowlist gate |
| [`approval-bridge/src/telegram-loop.ts`][loop] | Pure `dispatchUpdate()` for testability; free-text falls through to the chat bridge; new `/reset` / `/brain` / `/session` / `/forget` commands wired |
| [`approval-bridge/src/db.ts`][db] | Additive `chat_sessions` table; existing `approvals` schema untouched |
| [`approval-bridge/src/telegram.ts`][tg] | Added `sendChatAction` (typing heartbeat) and `SendMessageOptions.parseMode` so brain output can be sent without Markdown parsing |
| [`approval-bridge/src/config.ts`][cfg] | New env knobs: `OPENCLAW_DASHBOARD_URL`, `OPENCLAW_TELEGRAM_BRAIN`, `OPENCLAW_TELEGRAM_HISTORY_LIMIT`, `OPENCLAW_TELEGRAM_RUN_TIMEOUT_MS`, `OPENCLAW_TELEGRAM_ALLOWED_CHAT_IDS`, `OPENCLAW_DB_PATH` |
| [`dashboard/src/app/api/chat/route.ts`][droute] | String-only edits: SYSTEM_PROMPT additions + 3 tool descriptions (`puppet_conductor`, `conductor_hotkey`, `git_op`). No dispatcher changes |

[sse]: ../../../approval-bridge/src/sse.ts
[chat]: ../../../approval-bridge/src/telegram-chat.ts
[loop]: ../../../approval-bridge/src/telegram-loop.ts
[db]: ../../../approval-bridge/src/db.ts
[tg]: ../../../approval-bridge/src/telegram.ts
[cfg]: ../../../approval-bridge/src/config.ts
[droute]: ../../../dashboard/src/app/api/chat/route.ts

## See also

- [testing.md](./testing.md) — vitest harness usage + manual smoke
- [workflows.md](./workflows.md) — Telegram intake + Conductor flows
