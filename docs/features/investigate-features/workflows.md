# investigate-features — workflows

End-to-end user-facing flows.

## Flow A — first-time chat binding

1. Operator starts the bridge for the first time on a new Mac. The
   keychain has no `TELEGRAM_CHAT_ID` yet.
2. Operator messages the OpenClaw bot from their phone. Free text is
   **rejected** — the bridge replies "This bot is not bound to a chat
   yet. Send /register to authorize this chat."
3. Operator sends `/register`. The bridge writes the chat id to keychain
   under `TELEGRAM_CHAT_ID` and replies "✅ This chat (`<id>`) is now
   bound as the approval recipient."
4. From this point, free text from this chat goes through the chat
   brain; messages from any other chat are silently dropped.

(The previous behaviour was "auto-register the first chat that messages
the bot, no further check" — that allowed a leaked token + a single DM
to silently transfer control. The new rule was added during the
consolidation merge with x-outbound; the chat-binding tests now lock it
in.)

## Flow B — typical free-text turn

1. Operator: `take a screenshot of safari`.
2. Bridge:
   - Looks up `chat_sessions` for chat-id 42; if missing, creates a new
     session id and inserts.
   - Acquires the per-chat mutex.
   - Starts a `setInterval(sendChatAction("typing"), 4000)` heartbeat so
     the user sees the bot is "typing" during long tool runs.
   - Loads the session's chat history from
     `~/.openclaw/chat-sessions/<sid>.jsonl` (capped at
     `TELEGRAM_HISTORY_LIMIT` ≈ 20 messages).
   - POSTs `{messages, brain}` to `${DASHBOARD_BASE_URL}/api/chat`.
3. Dashboard streams SSE frames back. Bridge consumes them via
   `parseSseStream`.
4. Brain calls `screenshot({mode:"app", app:"Safari"})`. Dashboard
   returns a path. Brain emits `MEDIA:<abs-path>` so the dashboard UI
   would render it inline; the bridge intercepts the same line and
   posts the image to Telegram via `sendPhoto`.
5. Bridge stops the typing heartbeat, releases the mutex, returns.
6. Operator's phone shows the screenshot in the bot chat.

## Flow C — long tool run with intermediate output

1. Operator: `ship the openclaw dashboard fix to GitHub`.
2. Brain picks `ship_via_claude_code` (a multi-minute orchestrator).
3. The bridge's typing heartbeat keeps firing every 4 s during the
   3-5 minute run.
4. Each significant step (run_claude_code finished, opened PR, posted
   to channel) emits a status line that the brain summarises.
5. The bridge sends each summary as a separate Telegram message
   (chunked at 4000 chars, under the 4096 cap) so the operator sees
   live progress.
6. Final reply: "✅ Opened PR #<n> at <url>".

## Flow D — Conductor coding task

1. Operator: `open a Conductor workspace and add a TODO file to
   AstraeaWin`.
2. Brain (per the new SYSTEM_PROMPT rule) routes via `puppet_conductor`
   when the user explicitly names Conductor.
3. Tool call: `puppet_conductor({prompt: "...", repoPath: "AstraeaWin"})`.
4. Dashboard resolves `AstraeaWin` to the repo path under `~/code/`,
   constructs the `conductor://` deep link, and `/usr/bin/open`s it.
   Conductor.app foregrounds and creates a new git worktree under
   `<repoPath>/.conductor/<workspaceId>/`.
5. Dashboard returns `{ok:true, deepLink, screenshot}` — bridge sends
   the screenshot back to Telegram so the operator sees the workspace
   booted.
6. Operator: `now ask Conductor to push and open a PR`.
7. Brain → `conductor_hotkey({combo:"cmd,shift,y"})` (commit+push) then
   `conductor_hotkey({combo:"cmd,shift,p"})` (create PR).
8. Each hotkey returns a screenshot showing the result.

## Flow E — switching brains

1. Operator: `/brain qwen`.
2. Bridge sets `chat_sessions.brain = "qwen"` for chat-id 42 and replies
   "🧠 Brain set to *qwen*. Next message uses qwen."
3. Operator: `summarise the changes in this PR`.
4. Bridge POSTs `{messages, brain: "qwen"}` to `/api/chat`. Dashboard
   routes to the Qwen path (Lambda inference) instead of Bedrock.
5. Reply comes back through the same SSE stream + chunking pipe.

## Flow F — session reset

1. Operator's chat got long, brain is confused. Operator: `/reset`.
2. Bridge generates a new uuid, upserts `chat_sessions[42] = {sid: <new>, brain: <unchanged>}`.
3. Reply: "🔄 Started a new openclaw session: `<uuid>`."
4. Next free-text message starts a fresh `[]` history into the brain —
   no carry-over from before.

## Flow G — handler crash, redelivery on next poll

1. Bridge's loop calls `dispatchUpdate(u)` for an update.
2. Inside, `routeUserMessage` throws (e.g., dashboard returned a 502).
3. The loop's outer try/catch logs `[bridge] handler failed for
   update_id=<n>` and **does not** call `ackProcessedUpdate`.
4. The loop `break`s out of the batch.
5. Next poll: Telegram redelivers the same update id. The bridge has a
   chance to retry.
6. Once the dashboard recovers and the handler succeeds,
   `ackProcessedUpdate` advances the keychain-persisted cursor so a
   restart doesn't replay this same update again.

(The peek/ack pattern + the keychain-persisted cursor are the two halves
of the BUG #26 / x-outbound restart-replay fix that were integrated
during consolidation — see `MERGE_CONFLICTS.md`.)
