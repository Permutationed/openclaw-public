# x-outbound — workflows

End-to-end flows. Operator is on a phone (Telegram); the OpenClaw stack
is on a Mac mini.

## Flow A — draft-only post (default)

1. Operator: `/x-post just shipped a 3x speedup on chart loads — pgvector helps`.
2. Bridge → `/api/channels/x/cron/post?manual=1` (or the equivalent
   per-text route).
3. Dashboard:
   - Resolves voice corpus + topic embedding nearest neighbours.
   - Generates the draft via Bedrock (or Lambda if BEDROCK is down).
   - Validates against `lib/x/rules.ts`.
   - Looks up current mode for `posts` — `draft_only`.
   - Queues the draft as `{status: "queued", vendor: "postiz",
     mode: "draft_only", body: "..."}` in
     `~/.openclaw/dashboard/channels/x/queue.jsonl`.
   - Returns `{ok: true, queued: <id>, mode: "draft_only"}`.
4. Bridge replies to Telegram: "📝 Draft queued (id=<n>). Use the
   dashboard to review or `/x-mode posts approval` to switch."

## Flow B — approval-mode post

1. Operator: `/x-mode posts approval`.
2. Bridge → `/api/channels/x/mode` POST. Mode persisted.
3. Operator: `/x-post Topic`.
4. Dashboard:
   - Generates + validates as before.
   - Mode is `approval` → returns `{queued, pendingApproval: true}`
     **immediately**, **before** asking for human approval (this was
     fixed in wave 2: previously the HTTP request hung waiting for
     `requestApproval` to resolve).
   - Drives `requestApproval` async on a detached promise.
5. The `approval-bridge` daemon fires a Telegram approval prompt:
   ```
   🔔 Approval needed — dashboard:x_post
   <draft body>
   Reply: /approve <id> or /deny <id>
   Or just: /approve (latest pending)
   ```
6. Operator: `/approve`.
7. Bridge → `/approval/decide/<id>`. Daemon resolves the long-poll.
8. Dashboard's detached promise wakes, calls `gatedSendExistingItem`
   to actually push to Postiz.
9. Tweet appears on x.com. `sent.jsonl` records the success.

## Flow C — auto_post mode (fully autonomous)

1. Operator: `/x-mode posts auto_post`.
2. Operator: `/x-post Topic`.
3. Dashboard generates → validates → checks daily cap (default 3 posts/day).
4. If cap remaining > 0: posts via Postiz immediately. Returns
   `{ok: true, posted: true, postizId: "..."}`.
5. If cap remaining == 0: rejects with `{ok: false, outcome:
   "auto_failed", reason: "daily_cap_exceeded"}`.
6. If pause is on: rejects with `{ok: false, outcome: "paused"}`.

## Flow D — manual reply pipeline

1. Operator: `/x-reply https://x.com/foo/status/12345`.
2. Bridge → `/api/channels/x/reply` POST with `{url}`.
3. Dashboard:
   - Validates URL host (`x.com` / `twitter.com` only — wave 2 fix).
   - oembed fetches the parent tweet text (with multi-paragraph +
     entity decoding — wave 3 fix).
   - Generates a reply candidate via Bedrock with the parent tweet as
     conversational context.
   - Goes through the **replies** mode gate (independent of posts).
4. Same draft / approval / auto behaviour as posts.

## Flow E — pause kill switch

1. Operator: `/x-pause`.
2. Dashboard sets `paused: true` in `~/.openclaw/dashboard/channels/
   x/state.json` (atomic write).
3. **Both** posts and replies pipelines refuse to enqueue or send.
   Drafts that are already in the queue remain (for later review or
   manual send).
4. Manual UI clicks on already-queued items also refuse — they go
   through `gatedSendExistingItem`, which honours the pause flag.
5. `/x-resume` lifts the pause.

## Flow F — Postiz disconnect handling

1. Postiz is down (Mac mini reboot, container crash, etc.).
2. Cron tick or `/x-post` arrives → dashboard generates, gates, calls
   Postiz REST.
3. Postiz fetch fails (connection refused / 5xx).
4. The send is recorded as `{status: "error", errorMessage: "postiz: ..."}` in
   `sent.jsonl`. The queued item is **NOT removed from queue** so the
   operator can retry once Postiz is back.
5. Bridge surfaces a Telegram alert (`x_send_failed`).
6. Operator restarts Postiz, then `/x-post` (new) or PATCH the queue
   item with `{action: "send"}` to retry.

## Flow G — Telegram offset replay protection

(Cross-cutting with the BUG #26 / x-outbound restart-replay fix that
was integrated during consolidation.)

1. Operator sends `/x-post One` and `/x-post Two` over Telegram.
2. Bridge polls, gets both updates.
3. `dispatchUpdate` runs for `/x-post One` → Postiz call → `ackProcessedUpdate(N)`
   advances the keychain cursor + persists to keychain.
4. Bridge crashes mid-`/x-post Two` (no ack).
5. launchd restarts the bridge ~1 s later.
6. Bridge polls. `loadLastUpdateId()` reads N from keychain. Telegram
   only re-sends updates after N — so `/x-post One` is NOT replayed.
7. `/x-post Two` arrives, runs, gets acked.

(Without the keychain-persisted cursor, every restart would replay
24 h of pending updates. Without the peek/ack pattern, every handler
crash would silently skip the unprocessed remainder of the batch.)
