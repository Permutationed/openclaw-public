# app-janitor — testing

## Automated

There are no unit tests dedicated to app-janitor in the dashboard test
suite (it is mostly subprocess + filesystem orchestration around peekaboo
and `osascript`). The two automated checks that cover it indirectly:

```sh
cd dashboard && bunx tsc --noEmit   # types are checked end-to-end
cd dashboard && bun test src        # nothing fails in unrelated tests
```

## Manual — first boot

After deploying, watch the dashboard log for the startup line:

```
[app-janitor] started (essentials=Slack,Codex,Terminal idle=30min interval=5min)
```

If you see it, the janitor is in the loop. If you don't, check
`dashboard/src/server/boot.ts` to confirm the `startJanitor()` call still
fires after the flow scheduler.

## Manual — essential relaunch

1. Quit Slack from the Mac mini Dock (right-click → Quit).
2. Wait up to 5 min (one tick) — or force a tick by hitting the HTTP
   endpoint or asking the chat to call `app_janitor({action:"tick"})`.
3. Slack should relaunch. Verify in the dock and in the dashboard log
   for `[app-janitor] launched essential: Slack`.

## Manual — idle non-essential quit

1. Open a non-essential app (e.g. TextEdit) on the Mac mini.
2. Switch focus away to one of the essentials and leave it.
3. Wait > 30 min — or for testing, override the threshold via the HTTP
   endpoint:
   ```sh
   curl -H "Authorization: Bearer $OPENCLAW_TOKEN" \
        -X POST http://127.0.0.1:18790/api/actions/app-janitor \
        -d '{"action":"tick","idleMinutes":1}'
   ```
4. The janitor should call `osascript` to quit TextEdit. The HTTP
   response will list `quit` outcomes by app.
5. Re-run with `{"action":"status"}` and verify TextEdit is no longer in
   the running list.

## Manual — modal-save backoff

1. Open TextEdit, type something, do **not** save.
2. Drop focus to Slack and leave for > 30 min (or override `idleMinutes`
   as above).
3. The janitor will issue a quit. macOS will hold the quit on the unsaved
   dialog — the janitor's post-quit verification will see the app is
   still running and back off (exponentially: 5 min → 10 min → 20 min,
   capped).
4. Tick the janitor a second time inside the backoff window — the report
   should show `skipped: backoff` (or similar) for TextEdit. The unsaved
   dialog will not be re-fired at.

## Manual — HTTP control surface

```sh
# Status
curl -H "Authorization: Bearer $OPENCLAW_TOKEN" \
     -X POST http://127.0.0.1:18790/api/actions/app-janitor \
     -d '{"action":"status"}'

# Force a tick now (also returns the tick report)
curl -H "Authorization: Bearer $OPENCLAW_TOKEN" \
     -X POST http://127.0.0.1:18790/api/actions/app-janitor \
     -d '{"action":"tick"}'

# Stop the janitor (clears the interval; does NOT relaunch quit apps)
curl -H "Authorization: Bearer $OPENCLAW_TOKEN" \
     -X POST http://127.0.0.1:18790/api/actions/app-janitor \
     -d '{"action":"stop"}'

# Re-start with custom essentials
curl -H "Authorization: Bearer $OPENCLAW_TOKEN" \
     -X POST http://127.0.0.1:18790/api/actions/app-janitor \
     -d '{"action":"start","essential":["Slack","Codex"]}'
```

Without `Authorization: Bearer` from a non-loopback origin, the route
returns `401 unauthorized` (gated by `requireRouteAuth`).

## State file

`~/.openclaw/app-janitor-state.json` is the persisted state. It is safe
to delete — the janitor re-derives `firstSeen` / `lastFrontmost` from
the next peekaboo `apps list` and starts a fresh backoff history. Rough
shape:

```json
{
  "version": 1,
  "apps": {
    "com.tinyspeck.slackmacgap": {
      "name": "Slack",
      "bundleId": "com.tinyspeck.slackmacgap",
      "firstSeen": 1714512345678,
      "lastFrontmost": 1714519999000,
      "lastQuitAttempt": null,
      "quitFailures": 0
    }
  }
}
```
