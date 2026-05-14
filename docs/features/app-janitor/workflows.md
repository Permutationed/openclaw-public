# app-janitor — workflows

The user-visible flows. Each one is what the operator (the operator, on a phone)
either *asks* the janitor to do or *receives* from it.

## Flow A — autonomous tick (no operator action)

1. Dashboard boots. `boot.ts` calls `startJanitor()` after the flow scheduler.
2. Every 5 min the janitor:
   - Lists all running apps via `peekaboo apps list`.
   - Identifies the frontmost.
   - Updates `lastFrontmost` for that app, `firstSeen` for any new app.
   - For each essential: if not running, `peekaboo run -b <bundle-id>`.
   - For each non-essential whose `lastFrontmost` (or `firstSeen` fallback)
     is older than 30 min, and not in protected, and not in backoff:
     `osascript -e 'tell application id "<bundle-id>" to quit'`.
   - Verifies the quit landed; if not, increments `quitFailures` and
     applies exponential backoff before retrying.
3. State is persisted to `~/.openclaw/app-janitor-state.json` atomically.

The operator sees nothing except the result: idle apps disappear from the
Slack-mirrored screen, essentials are always there.

## Flow B — operator asks "what's running?" via Telegram

1. Operator sends `app_janitor status` to the Telegram bot (or any
   natural-language ask like "what apps are running on the mac?").
2. Bridge → dashboard chat brain → calls `app_janitor` tool with
   `{action: "status"}`.
3. Brain receives JSON: `{ running: [...], idleMinutes: {...},
   essentials: [...], protected: [...], lastTick: "...", config: {...} }`.
4. Brain renders a short summary back to Telegram, e.g.
   ```
   Running: Slack, Codex, Terminal, Cursor, Safari, Notion (6).
   Idle ≥ 30 min: Notion (45 min).
   Essentials: Slack ✓, Codex ✓, Terminal ✓.
   Last tick: 4 min ago.
   ```

## Flow C — operator asks for a manual cleanup tick

1. Operator: `clean up idle apps now` (or any phrasing).
2. Brain → `app_janitor({action: "tick"})`.
3. Janitor runs synchronously and returns a `TickReport`. The brain
   summarises:
   ```
   Quit Notion (idle 45 min). Slack/Codex/Terminal all good. No backoffs.
   ```

## Flow D — operator changes the essentials list

1. Operator: `make sure cursor is always running` (or
   `add Cursor to essentials`).
2. Brain → `app_janitor({action: "start", essential: [
     "Slack", "Codex", "Terminal", "Cursor"]})`.
3. The janitor restarts with the new config. Subsequent ticks treat
   Cursor as essential — if it crashes / is quit, the next tick
   relaunches it.
4. The new config persists across dashboard restarts because the
   essentials list is supplied per `start` call. (To make it persist
   across reboots, edit the `startJanitor()` call site in
   `dashboard/src/server/boot.ts` or add an env var override.)

## Flow E — modal-save dialog protection

1. Operator forgot to save a TextEdit document and stepped away.
2. Janitor tries to quit TextEdit — macOS shows the unsaved-document
   dialog and refuses the quit.
3. Janitor's post-quit verification sees TextEdit still running. It
   logs `quitFailures += 1` for that app and applies backoff
   (5 → 10 → 20 → 40 min, capped) before trying again.
4. Operator returns later, saves manually, or kills the dialog.
5. Next tick after backoff expires either succeeds (no dialog any more)
   or repeats — the operator can also override by calling
   `app_janitor({action: "tick", essential: ["TextEdit", ...]})` to
   pin TextEdit as essential and stop the quit attempts entirely.

## Flow F — pause the janitor for a debugging session

1. Operator: `stop closing my apps for a while`.
2. Brain → `app_janitor({action: "stop"})`.
3. The interval is cleared. Already-quit apps are not restored. State is
   preserved (so a later `start` resumes from the same backoff history).
4. When done: operator says `resume the janitor` → brain → `start`.
