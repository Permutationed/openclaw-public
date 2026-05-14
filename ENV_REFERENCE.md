# Environment & secrets reference

Single source of truth for every env var, Keychain item, file path, and
default the dashboard + approval-bridge read at boot. Codex consults this
when a workflow returns an "auth missing" / "URL empty" / "no token" error.

Keychain pattern: macOS login keychain, **service prefix** = `openclaw-dashboard`,
**account** = the variable name. Read/write:

```bash
security find-generic-password -s openclaw-dashboard -a <ACCOUNT> -w
security add-generic-password -U -s openclaw-dashboard -a <ACCOUNT> -w '<value>'
```

Resolution order in code (`dashboard/src/lib/env.ts` + `secrets.ts`):
**`process.env.<NAME>` → Keychain → default**.

---

## Dashboard envs

| Variable | Default | Where | Why |
|----------|---------|-------|-----|
| `PORT` | `18790` | dashboard binding | LaunchAgent plist or `--port` |
| `BIND` | `127.0.0.1` | binding host | `0.0.0.0` for LAN access |
| `OPENCLAW_LOCAL_TRUSTED` | (`true` in `npm run dev`) | `dashboard/src/proxy.ts` | dev shortcut: auto-issue session cookie at boot |
| `OPENCLAW_TOKEN` | random nonce per process | `dashboard/src/lib/route-auth.ts` | HMAC key for cookie signing + bearer auth. Write to Keychain to survive restart. |
| `OPENCLAW_GATEWAY_HTTP` | `http://127.0.0.1:18789` | `dashboard/src/lib/gateway.ts` | gateway URL for non-WS health checks |

## Lambda / Qwen / H100 (VOICE + email-campaign)

| Variable | Default | Where | Why |
|----------|---------|-------|-----|
| `LAMBDA_BASE_URL` | `""` (empty — broken) | `dashboard/src/lib/env.ts` | base URL for vLLM-compatible Qwen inference. Env wins, then `~/.openclaw/openclaw.json` `models.providers.lambda.baseUrl`. |
| `LAMBDA_API_KEY` | `""` (empty — broken) | `dashboard/src/lib/env.ts` | Authorization bearer for the H100. Env/keychain wins, then `~/.openclaw/openclaw.json` `models.providers.lambda.apiKey`. |
| `LAMBDA_MODEL` | `Qwen/Qwen2.5-72B-Instruct-AWQ` | `dashboard/src/lib/env.ts` | model name passed to the OpenAI-compatible client. Env wins, then the first Lambda model in `openclaw.json`. |

Smoke check after setting:

```bash
curl -fsS "$LAMBDA_BASE_URL/models" \
  -H "Authorization: Bearer $LAMBDA_API_KEY" | jq '.data[].id'
# expect a list including LAMBDA_MODEL
```

## Hunter (email-campaign enrichment)

| Variable | Default | Where | Why |
|----------|---------|-------|-----|
| `HUNTER_API_KEY` | `""` | `dashboard/src/lib/leads/hunter.ts` | Hunter.io API key (free tier OK) for company enrichment |

Without this, `enrichCompany()` annotates each row with `errors:["hunter:no-key"]`
and continues. The campaign still produces drafts, but with no enrichment context.

## Telegram (lead alerts, Stanford notify, bridge polling)

| Variable | Default | Where | Why |
|----------|---------|-------|-----|
| `TELEGRAM_BOT_TOKEN` | `""` | bridge `config.ts`, dashboard `lib/channels/telegram.ts` | bot token from @BotFather |
| `TELEGRAM_CHAT_ID` | `""` | same | numeric chat ID to deliver to (the operator's DM) |

Both no-op silently if unset — no test FAILs from this; mark PASS_WITH_NOTES.

## Outlook (email_lead_sweep)

Outlook is OAuth, not a static token. The dashboard uses an in-process MSAL
flow with a refresh token persisted to Keychain.

| Variable | Default | Where | Why |
|----------|---------|-------|-----|
| `OUTLOOK_CLIENT_ID` | (the operator's Azure app id) | `dashboard/src/lib/leads/inbox-reader.ts` | MSAL client |
| `OUTLOOK_REFRESH_TOKEN` | Keychain | `dashboard/src/lib/secrets.ts` | obtained via one-time browser consent flow |

Without these, `email_lead_sweep` returns `{ ok:false, error:"no inbox connected" }` —
expected fail-soft path.

## Approval bridge

| Variable | Default | Where | Why |
|----------|---------|-------|-----|
| `APPROVAL_BRIDGE_TOKEN` | auto-generated (32 hex) | `approval-bridge/src/server.ts:checkBridgeAuth` | bridge HTTP auth gate; install scripts auto-create one. |
| `APPROVAL_BRIDGE_PORT` | `18791` (`18792` in the shipped LaunchAgent) | `approval-bridge/src/config.ts`, `approval-bridge/launch-agents/ai.openclaw.approval-bridge.plist` | bridge HTTP port |
| `APPROVAL_BRIDGE_BIND` | `127.0.0.1` | `approval-bridge/src/config.ts` | bridge bind host |
| `OPENCLAW_DASHBOARD_URL` | `http://127.0.0.1:18790` | `approval-bridge/src/config.ts` | dashboard base URL for bridge callbacks |
| `OPENCLAW_TELEGRAM_BRAIN` | `bedrock` | `approval-bridge/src/config.ts` | default brain for Telegram chat sessions |
| `OPENCLAW_TELEGRAM_HISTORY_LIMIT` | `20` | `approval-bridge/src/config.ts` | Telegram chat history turns sent to dashboard |
| `OPENCLAW_TELEGRAM_RUN_TIMEOUT_MS` | `600000` | `approval-bridge/src/config.ts` | Telegram run timeout |
| `OPENCLAW_TELEGRAM_ALLOWED_CHAT_IDS` | none | `approval-bridge/src/config.ts` | optional allowlist for Telegram chats |
| `WILLOW_HOTKEY` | `command,control,option,shift` | `approval-bridge/src/willow-trigger.ts` | huddle / voice — excluded tonight |
| `BLACKHOLE_DEVICE_INDEX` | (none) | huddle | excluded |
| `WILLOW_USE_NO_HANDS` | `true` | huddle | excluded |
| `SLACK_CHANNEL_NAME` | `mac-mirror` | huddle | excluded |

## File paths

| Path | Owner | What |
|------|-------|------|
| `~/.openclaw/openclaw.json` | gateway + dashboard | tokens, gateway config, plugin entries (see `openclaw.example.json`) |
| `~/.openclaw/dashboard/automations.json` | dashboard scheduler | which flows are enabled |
| `~/.openclaw/dashboard/audit.sqlite` | audit-log writer | append-only event log |
| `~/.openclaw/dashboard/x-likes/{likes,kb,drafts,settings}.jsonl` | VOICE | per-record JSONL |
| `~/.openclaw/dashboard/playwright/<service>-profile/` | Playwright | logged-in browser profile per service |
| `~/.openclaw/dashboard/deploy-status.json` | auto-deploy.sh | last deploy outcome |
| `~/.openclaw/agents/main/sessions/*.jsonl` | gateway | raw session transcripts |
| `~/.openclaw/logs/*.log[.err.log]` | LaunchAgents | stdout / stderr |
| `~/.openclaw/memory-audit/history.jsonl` | memory_audit flow | RSS / heap snapshots |
| `~/.openclaw/screenshot-baselines/` | screenshot_regression | baseline PNG hashes |
| `~/Documents/openclaw-runs/campaigns/<slug>/` | email-campaign | drafts + annotated CSV |
| `~/.gbrain/brain.pglite/` | gbrain | PGLite directory |

## Required vs optional matrix

| Feature | Hard-required | Optional (degrades gracefully) |
|---------|---------------|--------------------------------|
| Dashboard boots | `bun`, `node`, `git`, `python3`, `openssl` | `OPENCLAW_TOKEN` (dev mode falls back) |
| Bridge boots | `bun` | `APPROVAL_BRIDGE_TOKEN` (auto-generated) |
| VOICE pipeline | `LAMBDA_BASE_URL` + `LAMBDA_API_KEY` + logged-in X profile | — |
| Email campaign | `LAMBDA_*` + Outlook OAuth (for sending) | `HUNTER_API_KEY` (no enrich without it) |
| Stanford lookup | logged-in Stanford profile | `TELEGRAM_BOT_TOKEN` (silent without) |
| LinkedIn pollers | logged-in LinkedIn profile | — |
| Auto-deploy | `git`, `npm`, `node` | — |
| Knowledge graph | Qdrant on `:6333` | — |
| Gateway sessions | OpenClaw gateway on `:18789` | — (dashboard handles disconnect) |

## How Codex sets a missing secret mid-run

1. Identify the missing var from the error toast / 4xx response body.
2. Look up the account name above.
3. `security add-generic-password -U -s openclaw-dashboard -a <ACCOUNT> -w '<value>'`.
4. Restart the dashboard:
   ```bash
   launchctl kickstart -k "gui/$(id -u)/ai.openclaw.dashboard"
   sleep 5
   curl -fsS http://127.0.0.1:18790/api/health >/dev/null && echo ok
   ```
5. Retry the workflow row.

If the value isn't available (the operator hasn't given Codex the H100 key, etc.),
mark the row BLOCKED with the var name. Do not invent values.
