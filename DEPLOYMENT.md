# Deployment playbook — fresh Mac → running OpenClaw

This is the bring-up procedure for a Mac that has nothing OpenClaw-related
installed. Codex follows this top-to-bottom in `Phase 0` of
`codex_runbook_codex-fixes-3.md`. After Phase 0 finishes, four LaunchAgents
are running and the dashboard at `http://127.0.0.1:18790/` answers
`api/health`.

The script paths assume the repo is checked out at one of:
- `~/conductor/workspaces/openclaw/pangyo` (Conductor workspace)
- `~/.openclaw/deploy/openclaw` (canonical deploy clone, created by `install-auto-deploy.sh`)

On the Mac Mini, the second one is what `auto-deploy.sh` keeps in sync with `origin/main`.

---

## 0. Prerequisites — install if missing

```bash
# Homebrew (skip if present).
/bin/bash -c "$(curl -fsSL https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh)"

# Required binaries.
brew install node git python@3 openssl@3 jq
# Bun, the JS runtime the dashboard + bridge use.
curl -fsSL https://bun.sh/install | bash
# Reload PATH.
. ~/.zshrc 2>/dev/null || true
. ~/.bashrc 2>/dev/null || true

# Verify (all must print a version):
node --version          # ≥ 20
npm --version
git --version
bun --version           # ≥ 1.3
python3 --version       # ≥ 3.10
openssl version
jq --version
```

If any version check fails, `Phase 0` stops with that error and posts it to
`run-log.md`. Don't try to "work around" — the install script needs all of
these on PATH.

**Optional but recommended** (only matters for huddle / voice-mirror, which
the operator excluded tonight; install only if a row references them):

```bash
brew install --cask blackhole-2ch
brew install --cask willow-voice
brew install --cask peekaboo
```

---

## 1. Repo checkout

The dashboard auto-deploy expects the repo at `~/.openclaw/deploy/openclaw`.
The bridge install script expects it at `<wherever-you-clone-it>` (relative
to its own location). Both paths can coexist.

If you're running Codex inside the Conductor workspace
(`~/conductor/workspaces/openclaw/pangyo`), you have a copy
already. The auto-deploy install will create the canonical
`~/.openclaw/deploy/openclaw` clone separately — that's fine, it's what the
LaunchAgents reference.

If you're running on a brand-new Mac Mini with no checkout:

```bash
mkdir -p ~/.openclaw/deploy
git clone --branch main --single-branch \
  https://github.com/<owner>/openclaw.git \
  ~/.openclaw/deploy/openclaw
```

---

## 2. Dashboard + auto-deploy LaunchAgents

```bash
cd ~/.openclaw/deploy/openclaw
bash dashboard/scripts/install-auto-deploy.sh
```

What this does (read it before you run — it's documented in the file head):

1. `git clone` (or pull) `<owner>/openclaw` into `~/.openclaw/deploy/openclaw`.
2. Render two LaunchAgent plists from
   `approval-bridge/launch-agents/templates/` and install into `~/Library/LaunchAgents/`:
   - `ai.openclaw.dashboard.plist` (long-running Next dev/start on port 18790)
   - `ai.openclaw.auto-deploy.plist` (hourly `git fetch` + build + kickstart)
3. Generate `APPROVAL_BRIDGE_TOKEN` (32 hex bytes) and write to macOS Keychain
   (service `openclaw-dashboard`, account `APPROVAL_BRIDGE_TOKEN`).
4. `launchctl bootstrap` the auto-deploy agent.
5. Run `auto-deploy.sh` once, which does the first `npm install` + `npm run build` + writes `~/.openclaw/dashboard/deploy-status.json`.
6. `launchctl bootstrap` the dashboard agent.

Verify:

```bash
launchctl list | grep -E 'ai\.openclaw\.(dashboard|auto-deploy)' | wc -l   # expect 2
curl -fsS http://127.0.0.1:18790/api/health | jq -e '.gateway' >/dev/null && echo dashboard ok
ls -la ~/.openclaw/dashboard/deploy-status.json
```

If the dashboard doesn't answer:

```bash
tail -100 ~/.openclaw/logs/dashboard.err.log
tail -100 ~/.openclaw/logs/auto-deploy.log
launchctl print "gui/$(id -u)/ai.openclaw.dashboard"   # exit code, last run
```

Common first-deploy failures:
- `npm install` ENOENT for native deps → run `xcode-select --install`, retry.
- `next: not found` → the LaunchAgent's PATH didn't include `node_modules/.bin`. Re-render the plist (`bash dashboard/scripts/install-auto-deploy.sh` is idempotent; it backs up the old plist first).

---

## 3. Approval-bridge + slack-mirror LaunchAgents

The bridge is what relays Telegram approvals + Slack-huddle wake events.
**Tonight the operator skipped huddle**, so the slack-mirror agent will install but
its event-watcher won't have anything to watch — that's fine. The bridge
itself (port 18792) is needed for some C-NNN workflows (C-037 health, etc.).

```bash
cd ~/.openclaw/deploy/openclaw/approval-bridge
bun install
bash launch-agents/install.sh
```

Verify:

```bash
launchctl list | grep -E 'ai\.openclaw\.(approval-bridge|slack-mirror)' | wc -l   # expect 2
curl -fsS http://127.0.0.1:18792/health | jq -e '.status' >/dev/null && echo bridge ok
```

If the bridge complains about missing Telegram token, that's NOT fatal for
testing — the bridge boots without it and exposes `/health`. Telegram
features just no-op.

---

## 4. Optional — gateway / OpenClaw orchestrator (port 18789)

The dashboard talks to a separate "OpenClaw gateway" on port 18789 over
WebSocket. This is the bundled `openclaw` npm package and is **not** in
this repo. Without it, `/api/health` returns `gateway:"disconnected"` and
`/sessions` shows empty — that's not a bug, just a degraded state.

Install (skip if not pre-installed; not required for any W- / C- / G- row
in this runbook):

```bash
npm install -g openclaw            # check current name with `npm search openclaw` first
openclaw doctor                    # one-time setup wizard, writes ~/.openclaw/openclaw.json
launchctl bootstrap "gui/$(id -u)" ~/Library/LaunchAgents/ai.openclaw.gateway.plist
```

If `npm` doesn't find a published `openclaw` package, the gateway is meant
to come from a separate private repo — leave it disconnected for testing and
mark gateway-dependent rows BLOCKED with reason "gateway not installed".

---

## 5. Optional — Qdrant (vectors, port 6333)

Used by the Mem0 / gbrain knowledge graph features. Required only for the
KG workflows (C-041, C-042, W-019). Skip if you're OK marking those
PASS_WITH_NOTES (empty result is acceptable).

```bash
brew install qdrant
brew services start qdrant
curl -fsS http://127.0.0.1:6333/collections | jq -e '.result' >/dev/null && echo qdrant ok
```

---

## 6. Required env / secrets — write to Keychain

The dashboard reads secrets from macOS Keychain (service prefix
`openclaw-dashboard`) at boot. Do this before retesting any VOICE / email-
campaign workflow.

```bash
# H100 / Lambda for VOICE + email-campaign personalization.
security add-generic-password -U -a "$USER" -s LAMBDA_BASE_URL \
  -w 'http://<YOUR_H100_HOST>:8000/v1'
security add-generic-password -U -a "$USER" -s LAMBDA_API_KEY \
  -w '<from-lambda-dashboard>'
# Optional: change the model.
security add-generic-password -U -a "$USER" -s LAMBDA_MODEL \
  -w 'Qwen/Qwen2.5-72B-Instruct-AWQ'

# Hunter for email enrichment.
security add-generic-password -U -a "$USER" -s HUNTER_API_KEY \
  -w '<from-hunter.io>'

# Telegram for alumni / lead notifications (optional but recommended).
security add-generic-password -U -a "$USER" -s TELEGRAM_BOT_TOKEN \
  -w '<from-botfather>'

# OpenClaw token (for cookie signing in production; dev mode uses a random nonce).
security add-generic-password -U -a "$USER" -s OPENCLAW_TOKEN \
  -w "$(openssl rand -hex 32)"
```

Then **restart the dashboard** so it picks up the new Keychain values:

```bash
launchctl kickstart -k "gui/$(id -u)/ai.openclaw.dashboard"
sleep 5
curl -fsS http://127.0.0.1:18790/api/health >/dev/null && echo dash ready
```

Verify the dashboard sees them (the dashboard exposes a redacted version on
the settings page, but the simplest CLI check is to re-trigger something
that uses the secret):

```bash
# If LAMBDA_* are wired correctly, this returns 200 with N drafts.
# If not, it returns an error JSON naming the missing secret.
curl -fsS -X POST http://127.0.0.1:18790/api/x-likes/run \
  -H 'Content-Type: application/json' \
  -d '{"action":"generate","n":1}' | jq
```

---

## 7. One-time browser logins (operator action — Codex CANNOT do these)

These are why the operator excluded LinkedIn end-to-end and the Stanford
end-to-end. Codex can verify they're already done, not perform them.

```bash
# X — the operator's account (one-time, headed Chromium).
cd ~/.openclaw/deploy/openclaw/dashboard
bun scripts/login-x.ts
# Expect: Chromium opens, you sign in, profile saved to
#   ~/.openclaw/dashboard/playwright/x-profile

# LinkedIn — separate script (currently no convenience wrapper). Manually:
bun -e 'import("./src/lib/linkedin-bot/login").then(m => m.openLoginWindow())'

# Stanford alumni directory — one-time SUNet + Duo.
bun scripts/stanford-login.ts
# Expect: Chromium opens → SUNet → Duo → alumni redirect →
#   ~/.openclaw/dashboard/playwright/stanford-profile
```

Codex's check (in C-001 etc.):

```bash
[ -d ~/.openclaw/dashboard/playwright/x-profile ]        && echo X ok
[ -d ~/.openclaw/dashboard/playwright/linkedin-profile ] && echo LinkedIn ok
[ -d ~/.openclaw/dashboard/playwright/stanford-profile ] && echo Stanford ok
```

If absent, the test row is BLOCKED — needs the operator at the keyboard.

---

## 8. Smoke check — all four LaunchAgents

```bash
launchctl list | grep -E '^[0-9-]+\s+[0-9]+\s+ai\.openclaw\.' | wc -l   # expect ≥ 3
# Want to see (PID column = number, not "-"):
#   <pid> 0  ai.openclaw.dashboard
#   <pid> 0  ai.openclaw.auto-deploy
#   <pid> 0  ai.openclaw.approval-bridge
#   <pid> 0  ai.openclaw.slack-mirror   (slack one is OK to be `-` if Slack not installed)

curl -fsS http://127.0.0.1:18790/api/health | jq
curl -fsS http://127.0.0.1:18792/health      | jq
```

All green → proceed to Phase 1 (testing suite).

---

## 9. Restart cookbook (when Codex changes code)

| You changed | Command |
|-------------|---------|
| `dashboard/src/**` | `cd ~/.openclaw/deploy/openclaw/dashboard && bun run build && launchctl kickstart -k "gui/$(id -u)/ai.openclaw.dashboard" && sleep 5` |
| `dashboard/scripts/**` | No restart needed — scripts are spawned per-call. |
| `approval-bridge/src/**` | `launchctl kickstart -k "gui/$(id -u)/ai.openclaw.approval-bridge"` (no build needed; tsx runs sources directly) |
| Plist template | Re-run `bash dashboard/scripts/install-auto-deploy.sh` (idempotent; backs up old plists). |
| Auto-deploy script | `launchctl kickstart -k "gui/$(id -u)/ai.openclaw.auto-deploy"` then `tail -f ~/.openclaw/logs/auto-deploy.log` |

After every restart, smoke check:

```bash
curl -fsS http://127.0.0.1:18790/api/health >/dev/null && echo dash ok
curl -fsS http://127.0.0.1:18792/health      >/dev/null && echo bridge ok
```

If either fails after a restart, do NOT proceed to the next workflow — fix
the boot issue first. A non-booting dashboard means subsequent FAIL
classifications are noise, not real bugs.

---

## 10. Tear-down (only if Codex needs to back out a partial install)

```bash
# Stop everything.
launchctl bootout "gui/$(id -u)/ai.openclaw.dashboard"      2>/dev/null || true
launchctl bootout "gui/$(id -u)/ai.openclaw.auto-deploy"    2>/dev/null || true
launchctl bootout "gui/$(id -u)/ai.openclaw.approval-bridge" 2>/dev/null || true
launchctl bootout "gui/$(id -u)/ai.openclaw.slack-mirror"   2>/dev/null || true

# Remove plists.
rm -f ~/Library/LaunchAgents/ai.openclaw.{dashboard,auto-deploy,approval-bridge,slack-mirror}.plist

# Move (don't delete) the deploy clone in case there's local state.
mv ~/.openclaw/deploy/openclaw ~/.openclaw/deploy/openclaw.bak.$(date +%s)
```

**DO NOT** delete `~/.openclaw/dashboard/`, `~/.openclaw/logs/`, or any
Keychain item without explicit the operator approval. Those contain audit DBs,
Playwright profiles, and other state that's expensive to rebuild.
