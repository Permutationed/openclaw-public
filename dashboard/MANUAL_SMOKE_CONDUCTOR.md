# Conductor.app — Manual Smoke (puppet_conductor + conductor_hotkey)

End-to-end verification that the chat brain now picks `puppet_conductor`
when the user asks for it, and that each documented hotkey fires on
the Conductor.app version installed on this Mac.

Background:
- Conductor URL scheme is registered as `conductor://` in
  `/Applications/Conductor.app/Contents/Info.plist` (verified).
- `puppetConductor()` in `dashboard/src/lib/conductor-puppet.ts` opens
  the URL via `/usr/bin/open -a Conductor`.
- `conductorHotkey()` foregrounds Conductor via peekaboo and sends a
  `cmd,...` combo. Hotkeys are the single piece of behaviour we cannot
  verify statically — they need a live keystroke on the running app.

## 0. Prerequisites
- Conductor.app installed (`/Applications/Conductor.app` exists).
- peekaboo installed at `/opt/homebrew/bin/peekaboo` with Screen
  Recording + Accessibility permissions granted.
- Dashboard running on `http://127.0.0.1:18790`.
- A repo path you're willing to let Conductor open
  (e.g. `~/code/openclaw`).
- A scratch Conductor workspace to test hotkeys against — DON'T run
  these against work-in-progress you care about.

## 1. Description sanity (no live test required)

Run the descriptor checks from the plan §9.2:
```sh
cd /path/to/openclaw/dashboard
grep -n -i "currently unavailable" src/app/api/chat/route.ts || echo "OK no stale stubs"
grep -n -i "Conductor" src/app/api/chat/route.ts | head
```
- [ ] `currently unavailable` returns no matches.
- [ ] System prompt block at line ~45 mentions `puppet_conductor` and
      lists the five hotkey combos.
- [ ] `puppet_conductor` and `conductor_hotkey` tool descriptions
      describe real behaviour (deep link, repoPath, hotkeys).

## 2. From the dashboard chat panel

Open `http://127.0.0.1:18790` in a browser, focus the chat input.

### 2.1 Explicit Conductor ask routes correctly
1. Type:
   `open a conductor workspace for ~/code/openclaw and add a one-line README change`
- [ ] A `tool_start` chip for `puppet_conductor` appears in the chat.
- [ ] Conductor.app foregrounds within ~2 s with a new workspace
      whose prompt matches the request.
- [ ] A `tool_result` chip shows JSON with
      `ok: true`, `url: "conductor://prompt?..."`, `repoPath` set,
      and a `screenshot` field pointing to a PNG that exists on disk.
- [ ] The chat panel renders the screenshot inline (the dashboard
      reads `mediaTag: MEDIA:<path>` for that).

### 2.2 Hotkeys
With the new Conductor workspace in the foreground, run each:
2. `press cmd shift p in conductor`
- [ ] `conductor_hotkey` is invoked with `combo: "cmd,shift,p"`.
- [ ] Conductor's *Create PR* panel opens.
3. `press cmd shift y in conductor`
- [ ] `combo: "cmd,shift,y"`. Commit-and-push action runs (or its
      confirmation modal opens, depending on workspace state).
4. `press cmd shift d in conductor`
- [ ] `combo: "cmd,shift,d"`. Diff viewer opens.
5. `press cmd k in conductor`
- [ ] `combo: "cmd,k"`. Command palette opens.
6. `press cmd shift m in conductor`
- [ ] `combo: "cmd,shift,m"`. Merge action opens (or its confirm
      modal).

If any hotkey doesn't match the documented behaviour, update the
description on `dashboard/src/app/api/chat/route.ts:218-222` to remove
the failing combo before merging.

### 2.3 No-Conductor work still uses run_claude_code
7. Type a plain coding request (no mention of Conductor):
   `open a one-line README PR for openclaw`.
- [ ] The brain calls `run_claude_code`, NOT `puppet_conductor`.
      (Verifies the system-prompt rule "Don't substitute Conductor
      for `run_claude_code` unless the user asked for it.")

### 2.4 git_op description sanity
8. Type:
   `git status on openclaw`
- [ ] The brain calls `git_op` with `op: "status"` and the response
      includes a `branch` + `statusLines` payload.
- [ ] No "currently unavailable" string appears anywhere.

## 3. Telegram → puppet_conductor (the headline case)

This duplicates the bridge runbook §2.8; redo it here as a single
end-to-end check on a fresh Telegram chat:

9. Open Telegram, message the bot: `make a one-line README PR for
   openclaw via conductor`.
- [ ] Conductor.app foregrounds.
- [ ] Telegram receives a screenshot + brief summary.
- [ ] Dashboard server logs show `puppet_conductor` was selected.

## 4. Sign-off
- [ ] All boxes above ticked.
- [ ] Any hotkey that didn't behave as documented has been removed
      from the description.
- [ ] A short note recorded somewhere durable (memory or commit) of
      the Conductor.app version this was verified against
      (currently 0.49.5, ContentModificationDate 2026-04-25).
