# x-outbound — testing

## Automated

```sh
cd dashboard
bunx tsc --noEmit         # 0 errors
bun test src              # 69 / 69 (the X codebase types are exercised
                          # via the route-auth + chat-route surfaces;
                          # there are no x-outbound-specific test files
                          # in this branch — the validation behaviour
                          # is verified by the curl smoke below)

cd ../approval-bridge
bunx tsc --noEmit         # 0 errors
bun run test              # 70 / 70 — telegram-loop tests cover /x-*
                          # command parsing + dispatch
```

## Prereqs for the manual smoke

Set these in keychain (account name in parentheses):

| Account | Required for |
|---|---|
| `OPENCLAW_TOKEN` | every mutating dashboard route |
| `LAMBDA_API_KEY` | chat + draft routes (Lambda inference fallback) |
| `POSTIZ_API_KEY` | actually posting to X via Postiz |
| `APPROVAL_BRIDGE_TOKEN` | approval-bridge HTTP endpoints |

Optional env:

```sh
export POSTIZ_X_INTEGRATION_ID="<id>"     # pin a specific X account
export POSTIZ_AUTH_SCHEME="bearer"        # for Postiz that requires Bearer
export POSTIZ_BASE_URL="http://127.0.0.1:5000"
```

## Manual — status + cron tick

```sh
# Show current modes + queue depth + caps
curl -H "Authorization: Bearer $OPENCLAW_TOKEN" \
     http://127.0.0.1:18790/api/channels/x/status

# Force a post tick now (returns 200 with paused:true if the kill switch is on)
curl -H "Authorization: Bearer $OPENCLAW_TOKEN" \
     -X POST http://127.0.0.1:18790/api/channels/x/cron/post \
     -d '{}'
```

## Manual — Telegram `/x-*` smoke

(Bridge + dashboard running, Telegram registered.)

```text
/x-help          → bridge prints every X command
/x-status        → bridge prints { posts: { mode: "draft_only", capRemaining: 3 },
                                   replies: { mode: "draft_only", capRemaining: 1 },
                                   paused: false }
/x-post Hello world from openclaw     → in default draft_only mode, queues
                                        a draft (no real send). Bridge confirms
                                        with the queued id.
/x-mode posts approval                → flip mode to approval
/x-post Topic                         → bridge replies "pending_approval, id=<n>"
                                        (approval-bridge fires a Telegram
                                        approval prompt almost immediately)
/approve                              → tweet appears on x.com via Postiz;
                                        sent.jsonl gets the entry.
/x-pause                              → kill switch on
/x-post Topic                         → "X outbound is paused — draft kept
                                         in queue."
/x-resume                             → kill switch off
```

## Manual — auth gate behaviour

```sh
# No token → 401
curl -X POST http://127.0.0.1:18790/api/channels/x/cron/post -d '{}'
# {"error":"auth required (Origin or bearer token)"}

# Bad token → 401
curl -H "Authorization: Bearer wrong" \
     -X POST http://127.0.0.1:18790/api/channels/x/cron/post -d '{}'
# {"error":"invalid bearer token"}

# Same-origin from the dashboard UI → 200 (Origin allowlist)
```

## Manual — gate bypass regression

This is the BUG #22 / consolidation integration test: a manual click in
the queue UI ("Send" on a queued X-via-Postiz item) used to bypass the
mode + cap gate. Verify it now goes through the gate:

1. `/x-mode posts auto_post` — flip both pipelines into auto_post just
   for this test.
2. `/x-post First`, `/x-post Second`, `/x-post Third` — fill the daily
   cap of 3 posts.
3. `/x-post Fourth` — bridge should reject with `auto_failed: cap
   exceeded`.
4. Now manually drop the cap (edit `~/.openclaw/dashboard/channels/x/
   caps.json` or call the topics route) — verify subsequent posts go
   through.
5. From the queue UI, click "Send" on a queued Postiz item: it should
   route through `gatedSendExistingItem`, which honours pause / mode /
   caps / rules.
6. Flip pause on → click "Send" again → 409 `paused`.

## Manual — secret rotation

Rotate the `LAMBDA_API_KEY` in keychain mid-session and verify the next
chat request picks up the new value within ~minutes (the dashboard's
`getSecret` cache has a short TTL, and the gateway-call site uses
`getLambdaApiKey()` for lazy resolution per the consolidation merge).

## DEPLOY guide

The original branch shipped `DEPLOY_X_OUTBOUND.md` at the repo root —
13 numbered steps to deploy onto the Mac mini. After this consolidation
that file is moved here for proximity to the rest of the X docs:
**[`DEPLOY.md`](./DEPLOY.md)**.
