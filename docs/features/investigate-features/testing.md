# investigate-features — testing

## Automated

```sh
cd approval-bridge
bunx tsc --noEmit            # 0 errors
bun run test                 # 70 tests across 4 files

cd ../dashboard
bunx tsc --noEmit            # 0 errors
bun test src                 # 69 tests across 10 files (none specific to invest-features
                             # directly, but chat-sessions / chat/route.ts are exercised
                             # via the file-lock and route-auth suites)
```

The bridge's vitest harness lives at `approval-bridge/test/`:

| File | Cases | What it covers |
|---|---:|---|
| `sse.test.ts` | 10 | SSE parser: multi-event frames, partial frames, empty data lines, the dashboard's exact `data: {...}\n\n` schema |
| `db-chat-sessions.test.ts` | 10 | `chat_sessions` table CRUD against a temp SQLite — get, upsert, set-brain, forget, brain coercion of bad data |
| `telegram-chat.test.ts` | 22 | Routing logic, history load, media extraction (`mediaTag` / `screenshot` / `path` / `MEDIA:`-line fallback), allowlist gate, per-chat mutex |
| `telegram-loop.test.ts` | 28 | `parseCommand` aliases, `dispatchUpdate` for every slash command, chat-binding security (auto-register only on `/start`/`/register`, dropping unrelated chats silently) |

To run a single file:

```sh
cd approval-bridge && bunx vitest run test/sse.test.ts
```

## Manual — Telegram free-text intake

Prereqs: bridge + dashboard running on the Mac mini, `TELEGRAM_BOT_TOKEN`
in keychain, and `/register` already issued from your phone so the chat
is bound.

| What you type | What you should see |
|---|---|
| `take a screenshot` | Bridge → POST /api/chat → brain calls `screenshot` tool → dashboard returns a path. Bridge extracts the media path and replies with the photo. |
| `what's in the dashboard repo right now?` | Brain calls `git_op({op:"status"})` (since git_op is now activated). You get a one-shot status reply. |
| `/reset` (or `/new`) | Bridge replies "🔄 Started a new openclaw session: \`<uuid>\`". Subsequent messages start a fresh history with the brain. |
| `/brain` | Bridge replies "Current brain: bedrock. Session: <uuid>." (or qwen). |
| `/brain qwen` | Bridge replies "🧠 Brain set to *qwen*. Next message uses qwen." |
| `/brain spaghetti` | Bridge replies "Brain must be `bedrock` or `qwen`." (no state change). |
| `/session` | Bridge replies with the session id + brain. |
| `/forget` | Bridge drops the chat-session row. The next free-text message will start a brand-new session id. |
| `/help` | Bridge prints the help text including the new commands. |

The full 19-step manual smoke is in `approval-bridge/MANUAL_SMOKE.md`.

## Manual — Conductor activation

Prereqs: Conductor.app installed and authenticated; `~/code/openclaw` (or
similar) is a git repo Conductor recognises.

1. `make a one-line README PR for openclaw via conductor` (Telegram).
2. Brain should pick `puppet_conductor` (because the prompt explicitly
   names Conductor) and call it with `prompt` + `repoPath: "openclaw"`.
3. Conductor.app foregrounds, creates a new worktree under
   `~/code/openclaw/.conductor/`, and seeds the prompt.
4. The bridge replies with the deep-link URL plus a screenshot of the
   Conductor workspace.
5. Optionally: brain follows up with `conductor_hotkey({combo:"cmd,shift,p"})`
   to ask Conductor to create the PR. Verify the PR appears on GitHub.

The full Conductor smoke (every documented hotkey combo) is in
`dashboard/MANUAL_SMOKE_CONDUCTOR.md`.

## Manual — `git_op` activation

The brain previously refused to use `git_op` because its description said
"Currently unavailable…". Verify the new behaviour:

1. From Telegram: `commit and push the openclaw dashboard changes`.
2. Brain calls `git_op({op:"status"})` to inspect, then
   `git_op({op:"commit", message:"…"})` and `git_op({op:"push"})` if there
   are unstaged edits.
3. The bridge mirrors the per-step output back to Telegram.

## Regression — chat-binding security

The 4 new tests added during consolidation cover the security rule that
a leaked bot token plus a single DM cannot silently transfer control of
the bridge:

```sh
cd approval-bridge && bunx vitest run test/telegram-loop.test.ts \
  --reporter=verbose | grep -E "/(register|start) from an un-bound|free text from un-bound|messages from a chat other"
```

You should see four passing test names. Manually:

1. From a Telegram account that is **not** the registered chat,
   message the bot. The bot should not reply (silent drop).
2. From the registered chat, send `/register` again — it should bind
   (idempotent).
3. From a fresh chat with no chat bound: send any free text — bot
   replies "This bot is not bound to a chat yet. Send /register to
   authorize this chat."
