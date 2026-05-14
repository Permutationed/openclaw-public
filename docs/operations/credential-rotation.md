# Credential rotation runbook — `OPENCLAW_TOKEN` & `LAMBDA_API_KEY`

Operator-driven procedure. Use this when:

- a token leaks into git history (`<owner>/li-outbound` accidentally
  committed `DEV_OPENCLAW_TOKEN` and `DEV_LAMBDA_API_KEY` as constants in
  `dashboard/src/lib/env.ts` — they've been removed from the consolidated
  tree but remain in the history of every branch that touched that file),
- a routine quarterly rotation is due, or
- a Lambda inference key is rotated upstream.

Run on the **production Mac mini**, not in a Conductor workspace.

---

## Prerequisites

- macOS Keychain access (the user must be signed in to the Mac mini).
- `security` CLI (preinstalled).
- A LaunchAgent-managed dashboard process (`ai.openclaw.dashboard`) so
  `launchctl kickstart` picks up the new value without manual restart.
- `curl` and `jq`.

## 1. Generate the new `OPENCLAW_TOKEN`

```bash
NEW_TOKEN="$(openssl rand -hex 32)"   # 256-bit token, hex-encoded
```

Do **not** echo it to the terminal history. Hold it only in this shell.

## 2. Write the new `OPENCLAW_TOKEN` to Keychain

```bash
security add-generic-password -U \
  -a "$USER" \
  -s OPENCLAW_TOKEN \
  -w "$NEW_TOKEN"
```

`-U` updates if already present, creates if not.

## 3. Rotate `LAMBDA_API_KEY`

1. Generate a new key in the Lambda dashboard (or your inference provider's
   console).
2. Write the new key to Keychain:

   ```bash
   security add-generic-password -U \
     -a "$USER" \
     -s LAMBDA_API_KEY \
     -w '<new-key-from-lambda-dashboard>'
   ```

3. (Optional) After the dashboard verifies the new key works, revoke the
   old key in the Lambda dashboard.

## 4. Restart the dashboard so it picks up the new values

```bash
launchctl kickstart -k "gui/$(id -u)/ai.openclaw.dashboard"
```

Wait ~5 seconds for the dashboard to come back up.

## 5. Verify

`OPENCLAW_TOKEN` — confirm the dashboard signs cookies with the new value
by hitting `/api/health` with an `Authorization: Bearer <new-token>` and
expecting a 200 with `gateway` populated (instead of the
liveness-only payload returned to unauthenticated callers):

```bash
curl -fsS http://127.0.0.1:18790/api/health \
  -H "Authorization: Bearer $NEW_TOKEN" | jq .ok
# expect: true
```

`LAMBDA_API_KEY` — re-trigger an x-likes generate so the dashboard
exercises the Lambda endpoint:

```bash
curl -fsS -X POST http://127.0.0.1:18790/api/x-likes/run \
  -H "Authorization: Bearer $NEW_TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"action":"generate","n":1}' | jq
# expect: 200 with a drafts entry; NOT { error: "lambda:no-key" }
```

If either check fails, the LaunchAgent didn't pick up the new Keychain
value — re-run step 4.

## 6. Communicate

- Update the team/log/Slack with the rotation date so the next quarterly
  rotation is calendared.
- Don't post the new token. Confirmation that the dashboard is healthy is
  the only externally-visible signal needed.

---

## Why we don't force-rewrite git history

The leaked `DEV_*` constants remain in the history of every branch that
ever touched `dashboard/src/lib/env.ts` (`<owner>/li-outbound`,
`<owner>/openclaw`, etc.). Rewriting history to scrub them would:

- invalidate every developer's local clone,
- break every existing PR that branched off the affected commits,
- require a coordinated push-force across the org.

Rotating the secrets is the cheaper, safer mitigation — the historical
values become useless once they're rotated. The consolidated tree never
references them again (the lazy `getOpenclawToken()` /
`getLambdaApiKey()` resolvers in `dashboard/src/lib/env.ts` pull from
Keychain at request time, so module load is no longer load-bearing).
