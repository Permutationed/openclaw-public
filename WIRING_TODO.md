# Wiring TODO — what's still hanging in the air

For each merged feature, the gap between "code exists + tests pass" and
"runs end-to-end on the Mac Mini in production." Ordered by user-impact.

Owner column: **JOSH** = needs the operator at the keyboard (auth, secrets, hardware).
**CODE** = wireable in code, no human gate. **DEPLOY** = needs the LaunchAgent
install pass.

---

## §1. VOICE pipeline → H100 / Qwen — needs an endpoint

`LAMBDA_BASE_URL` / `LAMBDA_API_KEY` / `LAMBDA_MODEL` env+Keychain
requirements moved to **[`DEPLOYMENT.md` §6](DEPLOYMENT.md)** so they're
part of the bring-up checklist (`security add-generic-password` lines
for each). They are no longer tracked here.

The remaining VOICE wiring items live below.

| What | File:line | Owner | Action |
|------|-----------|-------|--------|
| `x_likes_poll` not enabled in `automations.json` | runtime config in `~/.openclaw/dashboard/automations.json` | CODE or JOSH | Either pre-seed via `POST /api/flows/automations` `{ "name": "x_likes_poll", "enabled": true }` at first boot, or click the "enable" toggle in the Schedule UI. |
| `x_drafts_generate` not enabled | same | CODE or JOSH | Same. |
| Cold-start scrape may take 5+ minutes | `dashboard/src/lib/x-likes/scraper.ts` | — | Trigger first scrape manually via VoiceSection "Scrape likes" button so the cron doesn't time out on first run. |

**Smoke check (CLI)** — assumes the keychain seeded `LAMBDA_BASE_URL` /
`LAMBDA_API_KEY` per DEPLOYMENT.md §6:

```bash
curl -fsS "$LAMBDA_BASE_URL/models" -H "Authorization: Bearer $LAMBDA_API_KEY" | jq '.data[].id'
# expect: ["Qwen/Qwen2.5-72B-Instruct-AWQ"]
```

---

## §2. Stanford alumni bot — CLI-only, no UI/scheduler hook

| What | File:line | Owner | Action |
|------|-----------|-------|--------|
| One-time SUNet+2FA login | `dashboard/scripts/stanford-login.ts` | JOSH | `bun scripts/stanford-login.ts` → opens headed Chromium → SUNet → Duo. Profile saved to `~/.openclaw/dashboard/playwright/stanford-profile`. 30-min idle timeout. |
| `TELEGRAM_BOT_TOKEN` defaults to empty | `approval-bridge/src/config.ts` reads via Keychain | JOSH | Set via `security add-generic-password -a $USER -s TELEGRAM_BOT_TOKEN -w '<token>'`. Otherwise alumni notifications no-op silently. |
| No `/api/stanford/lookup` route | n/a | CODE | If you want the bot callable from the dashboard or Telegram, add a route + flow registry entry. ~80 LOC; not blocking tonight. |
| No registered cron flow | `dashboard/src/lib/flows/registry.ts` | CODE | If you want overnight bulk lookups, register `stanford_alumni_sweep` flow that reads a queue file and calls `stanford-lookup` for each. ~40 LOC; not blocking tonight. |

**Smoke check (CLI):**
```bash
cd dashboard && bun scripts/stanford-lookup.ts -- "Owner"
# expect: { name, email, classYear, ... } JSON line on stdout
```

---

## §3. Auto-deploy LaunchAgents — operator install required

| What | File:line | Owner | Action |
|------|-----------|-------|--------|
| `install-auto-deploy.sh` not run yet on Mac Mini | `dashboard/scripts/install-auto-deploy.sh` | JOSH (Mac Mini) | One-time `bash dashboard/scripts/install-auto-deploy.sh`. Modifies `~/Library/LaunchAgents` and writes `APPROVAL_BRIDGE_TOKEN` to Keychain. **Do this on the Mac Mini, not in this Conductor workspace.** Class C destructive — runbook excludes it. |
| AutoDeployPanel UI surface absent | `dashboard/src/components/settings/` | CODE | PR #36 body claims a panel; no panel file on `origin/main`. Add `AutoDeployPanel.tsx` that calls `/api/auto-deploy/status`, with three buttons (Run / Pause / Resume). ~120 LOC. Not blocking — API works. |
| TopBar SHA pill | `dashboard/src/components/TopBar.tsx` | CODE | Same — referenced in README but not implemented. Show `git rev-parse --short HEAD` in the top bar with a link to settings. ~30 LOC. |
| `APPROVAL_BRIDGE_TOKEN` Keychain item | macOS Keychain | JOSH | Set during `install-auto-deploy.sh`, or pre-create with `security add-generic-password -a $USER -s APPROVAL_BRIDGE_TOKEN -w "$(openssl rand -hex 32)"`. |

**Smoke check (CLI):**
```bash
TOKEN=$(security find-generic-password -a "$USER" -s APPROVAL_BRIDGE_TOKEN -w)
curl -fsS http://127.0.0.1:18790/api/auto-deploy/status -H "X-OpenClaw-Token: $TOKEN" | jq
```

---

## §4. Email campaign source — Hunter + Lambda creds + scheduling

| What | File:line | Owner | Action |
|------|-----------|-------|--------|
| `HUNTER_API_KEY` not in `openclaw.example.json` | `dashboard/src/lib/leads/hunter.ts` | JOSH | Set via env or Keychain (`HUNTER_API_KEY`). Without it, `enrichCompany()` returns a row with an `errors: ["hunter:no-key"]` annotation. (Now also captured in DEPLOYMENT.md §6.) |
| `LAMBDA_BASE_URL` / `LAMBDA_API_KEY` | (see DEPLOYMENT.md §6) | JOSH | Moved to the deploy checklist. Without them, draft generation throws and the row is skipped. |
| No campaign source UI surfacing | `dashboard/src/components/channels/EmailPageClient.tsx` | CODE | Today the only way to start a campaign is via `POST /api/channels/email/source/import` with a multipart CSV. Add a CSV-picker + slug input + template textarea on the email page. ~150 LOC. Not blocking — API works. |
| No cron — research is manual only | `dashboard/src/lib/flows/registry.ts` | CODE | If you want overnight campaign refresh, register `email_campaign_refresh` flow. ~40 LOC. Not blocking. |
| Output dir `CAMPAIGNS_DIR` defaults to `~/Documents/openclaw-runs/campaigns` | `dashboard/src/lib/env.ts:84` | — | Pre-create it; the source code does `mkdir -p` but only on first write. |

**Smoke check (CLI, no real personalization):**
```bash
# Drop a 3-row CSV under /tmp first.
curl -fsS -X POST http://127.0.0.1:18790/api/channels/email/source/import \
  -F slug=overnight-smoke \
  -F file=@/tmp/targets.csv | jq
ls -la ~/Documents/openclaw-runs/campaigns/overnight-smoke/
```

---

## §5. Dashboard session auth — production token

| What | File:line | Owner | Action |
|------|-----------|-------|--------|
| `OPENCLAW_TOKEN` optional | `dashboard/src/lib/env.ts` | JOSH (production) | Local dev with `OPENCLAW_LOCAL_TRUSTED=true` works without it. For LAN deploy, set `OPENCLAW_TOKEN` in Keychain so the cookie survives restart and the bridge can verify. |
| `OPENCLAW_LOCAL_TRUSTED` default | `dashboard/package.json:5` | — | Already set in `npm run dev`. No action. |

---

## §6. PR #38 consolidation drift — CLOSED (accept 12-route shape)

**WONTFIX** as of 2026-05-11 (Plan F Task 8). The 12-route shape is now
canonical. See FEATURE_AUDIT.md for the rationale. No follow-up unless
a future nav rework is product-driven.

---

## §7. LinkedIn (excluded but listed for completeness)

- One-time login: `bun scripts/login-x.ts` (X) and a corresponding LinkedIn
  flow that requires the operator to click "Sign in" in a Chromium window.
- These are excluded from the overnight Codex run because Codex can't drive
  the SSO consent flow without the human.

---

## §8. Approval-bridge — Telegram bot live test

- Bot itself runs via `ai.openclaw.approval-bridge` LaunchAgent (port 18792).
- Live message round-trip needs the operator's phone. Excluded tonight.
- The runbook covers the bridge via gate workflows (typecheck, vitest, /health).

---

## Pre-flight env checklist

Set these before kicking off the overnight Codex pass on the Mac Mini:

```bash
# Required for VOICE + email-campaign:
export LAMBDA_BASE_URL='http://<YOUR_H100_HOST>:8000/v1'   # or your H100
export LAMBDA_API_KEY='<from-lambda-dashboard>'
export HUNTER_API_KEY='<from-hunter.io>'                # for campaigns

# Required for auto-deploy API smoke:
security add-generic-password -U -a "$USER" -s APPROVAL_BRIDGE_TOKEN \
  -w "$(openssl rand -hex 32)"

# Optional but recommended:
security add-generic-password -U -a "$USER" -s TELEGRAM_BOT_TOKEN -w '<bot-token>'
security add-generic-password -U -a "$USER" -s OPENCLAW_TOKEN \
  -w "$(openssl rand -hex 32)"
```

Then verify:

```bash
curl -fsS "$LAMBDA_BASE_URL/models" -H "Authorization: Bearer $LAMBDA_API_KEY" >/dev/null && echo H100 ok
[ -n "$HUNTER_API_KEY" ] && echo Hunter ok
security find-generic-password -a "$USER" -s APPROVAL_BRIDGE_TOKEN -w >/dev/null && echo bridge token ok
```

---

## Parallelization question

the operator asked: *"can two Codex sessions Computer-Use the same machine in
parallel?"*

**Short answer: not for UI rows, yes for CLI/gate rows.**

- Computer Use drives the actual mouse and keyboard on one display. Two Codex
  sessions doing UI work would stomp on each other's clicks. Don't try.
- CLI / curl / gate workflows (the C-NNN and G-NNN rows) only touch shells,
  files, and HTTP. Those can run in parallel — they don't compete for the
  pointer.
- The runbook splits into two **lanes** so you can optionally hand the CLI
  lane to a second Codex session if you want:
  - **Lane A — UI lane.** All W-NNN rows. One Codex session, one Chromium.
  - **Lane B — CLI/gate lane.** All C-NNN and G-NNN rows. Optional second
    Codex session. Same git branch, but commits coordinated by appending a
    lane tag in the commit message (`fix(area): … [W-NNN, lane=A]` or
    `[C-NNN, lane=B]`) to make conflicts visible.

If you only want one session, run them sequentially: lane A first, then lane B.
The runbook supports either.
