# Deploy: X Outbound Automation (Mac mini setup guide)

This guide takes a fresh Mac and gets the X outbound automation running end-to-end. Start to finish: ~45 minutes once accounts are ready. Optimized for a Mac mini you'll leave running 24/7.

## What you're deploying

Three processes run together:

1. **Postiz** (Docker, port 5000) — open-source self-hosted Buffer/Hypefury alternative. Owns the X OAuth and the actual posting.
2. **OpenClaw dashboard** (Next.js, port 18790) — generates content with Claude Sonnet 4.6 via AWS Bedrock; owns the queue + voice + rules + gate logic.
3. **OpenClaw approval-bridge** (Node, port 18791) — Telegram bot for commands and approval gates.

You drive it from Telegram with `/x-post`, `/x-reply`, `/x-mode`, etc. Nothing posts to X without your approval until you flip a gate.

```
        ┌──────────────┐         ┌──────────────────┐         ┌──────────┐
Telegram│  /x-post …   │ ──────▶ │ approval-bridge  │ ──────▶ │ dashboard│
        └──────────────┘         │   :18791         │         │  :18790  │
              ▲                  └──────────────────┘         └─────┬────┘
              │  approval                                           │
              │  prompt                                             ▼
        ┌─────┴────────────────────────────────────────────┐    ┌────────┐
        │ approval-bridge SQLite + long-poll               │    │ Postiz │
        │ /approval ←  dashboard requests gate             │    │  :5000 │──▶ x.com
        └──────────────────────────────────────────────────┘    └────────┘
```

---

## Prereqs

Install with Homebrew:

```bash
# Required
brew install node@20 git
brew install --cask docker          # Docker Desktop. Or: brew install --cask orbstack

# Recommended
brew install gh                      # GitHub CLI
brew install jq                      # for inspecting JSON responses
```

Verify:

```bash
node --version    # ≥ v20
docker --version  # ≥ 24
git --version
```

You also need:
- **AWS account with Bedrock model access** for `us.anthropic.claude-sonnet-4-6` in `us-west-2`. In the AWS console, go to **Bedrock → Model access** and request the Anthropic Claude Sonnet line. Create an IAM user with `AmazonBedrockFullAccess`, save the access key + secret.
- **An X account** for posting. You'll connect it via Postiz's OAuth flow.
- **Telegram account** to receive approvals + send commands.
- **Public callback URL for Postiz X OAuth** if your Mac mini isn't internet-reachable. Easiest: a Cloudflare Tunnel (free).

### Cloudflare Tunnel (only if needed for OAuth)

```bash
brew install cloudflared
cloudflared tunnel login
cloudflared tunnel create postiz
# Add this to /etc/cloudflared/config.yml or ~/.cloudflared/config.yml:
#   tunnel: <tunnel-id>
#   credentials-file: ~/.cloudflared/<tunnel-id>.json
#   ingress:
#     - hostname: postiz.your-domain.com
#       service: http://localhost:5000
#     - service: http_status:404
cloudflared tunnel route dns postiz postiz.your-domain.com
sudo cloudflared service install   # runs cloudflared as a launchd service
```

Now `https://postiz.your-domain.com` reaches your Mac's port 5000. You'll set this as Postiz's `MAIN_URL` in step 2.

---

## Step 1 — Clone the repo

```bash
mkdir -p ~/code && cd ~/code
gh repo clone <your-org>/openclaw-sacramento     # or git clone git@github.com:...
cd openclaw-sacramento
```

The branch with the X outbound module is `<owner>/x-outbound` (or whatever it's been renamed/merged to). Check it out if needed:

```bash
git fetch origin
git checkout main               # or the merged branch
```

---

## Step 2 — Stand up Postiz

Postiz handles all the X OAuth complexity for free, and it's open-source. Run it in Docker:

```bash
mkdir -p ~/postiz && cd ~/postiz

cat > docker-compose.yml <<'EOF'
services:
  postiz:
    image: ghcr.io/gitroomhq/postiz-app:latest
    container_name: postiz
    restart: always
    environment:
      MAIN_URL: "http://localhost:5000"
      FRONTEND_URL: "http://localhost:5000"
      NEXT_PUBLIC_BACKEND_URL: "http://localhost:5000/api"
      JWT_SECRET: "REPLACE-WITH-RANDOM-32-CHAR-STRING"
      DATABASE_URL: "postgresql://postiz:postiz@postgres:5432/postiz"
      REDIS_URL: "redis://redis:6379"
      STORAGE_PROVIDER: "local"
      UPLOAD_DIRECTORY: "/uploads"
      NEXT_PUBLIC_UPLOAD_DIRECTORY: "/uploads"
    ports:
      - "5000:5000"
    volumes:
      - postiz-config:/config
      - postiz-uploads:/uploads
    depends_on:
      - postgres
      - redis

  postgres:
    image: postgres:16-alpine
    container_name: postiz-postgres
    restart: always
    environment:
      POSTGRES_PASSWORD: postiz
      POSTGRES_USER: postiz
      POSTGRES_DB: postiz
    volumes:
      - postiz-pg:/var/lib/postgresql/data

  redis:
    image: redis:7-alpine
    container_name: postiz-redis
    restart: always
    volumes:
      - postiz-redis:/data

volumes:
  postiz-config:
  postiz-uploads:
  postiz-pg:
  postiz-redis:
EOF

# Generate a random JWT secret
sed -i '' "s/REPLACE-WITH-RANDOM-32-CHAR-STRING/$(openssl rand -hex 16)/" docker-compose.yml

docker compose up -d
docker compose logs -f postiz | head -40   # watch first boot
```

Wait ~30 seconds. Open `http://localhost:5000`:

1. Create an admin account
2. **Settings → Channels → Add channel → X (Twitter)**
3. OAuth flow: log into the X account you want to post from, authorize Postiz
4. **Settings → Public API → Generate API key**, copy the key — you'll need it in Step 3

If Postiz's X integration needs a public callback (which it does for X's OAuth), you must use the Cloudflare Tunnel route or expose Postiz publicly first. Update `MAIN_URL`/`FRONTEND_URL` to the public URL and `docker compose up -d` again.

---

## Step 3 — macOS Keychain entries

The dashboard reads from `service openclaw-dashboard`. Save every secret:

```bash
SVC="openclaw-dashboard"

# Postiz
security add-generic-password -U -s "$SVC" -a POSTIZ_API_KEY -w '<your-postiz-api-key>'

# AWS Bedrock (for content generation)
security add-generic-password -U -s "$SVC" -a AWS_ACCESS_KEY_ID -w 'AKIA...'
security add-generic-password -U -s "$SVC" -a AWS_SECRET_ACCESS_KEY -w '<aws-secret>'
security add-generic-password -U -s "$SVC" -a AWS_REGION -w 'us-west-2'

# Telegram bot token (get this in Step 4 first, then come back)
security add-generic-password -U -s "$SVC" -a TELEGRAM_BOT_TOKEN -w '<bot-token>'
```

Verify any one with:

```bash
security find-generic-password -s "$SVC" -a POSTIZ_API_KEY -w
```

If you used a non-default Postiz URL (e.g. Cloudflare Tunnel), set the env var globally so the dashboard finds it:

```bash
echo 'export POSTIZ_BASE_URL=https://postiz.your-domain.com' >> ~/.zshrc
```

(Or hard-code it in a launchd plist later — see Step 13.)

---

## Step 4 — Telegram bot

1. In Telegram, open a chat with **@BotFather** → send `/newbot` → pick a name → save the bot token
2. Save the token to keychain (Step 3)
3. Find your new bot in Telegram, open the chat, send `/start` — this auto-registers your chat ID with the approval-bridge once it's running

---

## Step 5 — `~/.openclaw/openclaw.json` (legacy fallback)

Some channel config falls back to a JSON file if keychain hasn't been hydrated yet. Create it even though keychain wins:

```bash
mkdir -p ~/.openclaw
cat > ~/.openclaw/openclaw.json <<EOF
{
  "channels": {
    "telegram": {
      "enabled": true,
      "botToken": "$(security find-generic-password -s openclaw-dashboard -a TELEGRAM_BOT_TOKEN -w 2>/dev/null)"
    }
  }
}
EOF
chmod 600 ~/.openclaw/openclaw.json
```

---

## Step 6 — Build & run the dashboard

```bash
cd ~/code/openclaw-sacramento/dashboard
npm install

# Quick test (dev server, hot reload):
npm run dev
# In another terminal:
curl http://127.0.0.1:18790/api/health
# When done testing, Ctrl+C and switch to production:

npm run build
PORT=18790 npm start
```

The dashboard runs on port 18790 by default. Override via `PORT` env var if needed.

---

## Step 7 — Build & run the approval-bridge

```bash
cd ~/code/openclaw-sacramento/approval-bridge
npm install
npm start
```

Default port 18791. Logs go to stdout. In Telegram, message your bot:

```
/help
```

You should see the standard help output plus `/x-help — X outbound commands` listed at the bottom. Send `/x-help` to confirm the X commands are wired.

---

## Step 8 — Seed the voice corpus

The voice corpus tells the generator how to sound. Each file is one example tweet. The generator picks 5–10 most-similar examples per generation via Jaccard token overlap.

```bash
mkdir -p ~/.openclaw/dashboard/channels/x/voice

cat > ~/.openclaw/dashboard/channels/x/voice/01-shipping.md <<'EOF'
---
why: punchy first-person, no hedging, single sentence
---
shipping > talking. spent the week on biometrics workflows, not tweet threads.
EOF

cat > ~/.openclaw/dashboard/channels/x/voice/02-clinical.md <<'EOF'
---
why: domain-specific, takes a position, names the boring detail
---
SDTM mappers are 80% of the trial-data work nobody talks about. fix them and you cut weeks off submission.
EOF

cat > ~/.openclaw/dashboard/channels/x/voice/03-anti-cliche.md <<'EOF'
---
why: refuses cliches, prefers concrete numbers
---
"AI for healthcare" is a slide. show me your time-from-CRF-to-SDTM and I'll know if it's real.
EOF
```

Add 15-30 of your own past tweets — the more diverse the topics, the better the voice match across topics. **The system retrieves examples by topic similarity, so seeding examples on multiple topics matters more than seeding many on one.**

Voice file format: optional YAML frontmatter with a `why:` annotation; everything below the second `---` is the example tweet.

---

## Step 9 — Set rules.json

Hard constraints the validator enforces post-generation:

```bash
cat > ~/.openclaw/dashboard/channels/x/rules.json <<'EOF'
{
  "max_length": 280,
  "banned_phrases": ["guarantee", "10x", "game-changer", "synergize"],
  "required_disclaimers": [],
  "max_posts_per_day": 3,
  "max_replies_per_target_per_day": 1
}
EOF
```

- `max_length`: hard reject if generation exceeds it
- `banned_phrases`: case-insensitive substring rejection
- `required_disclaimers`: substrings that MUST appear (e.g. `"#ad"` if you're posting paid promotion)
- `max_posts_per_day`: cap enforced in `auto_post` and `approval` modes; counts items in `sent.jsonl` from local-midnight onward
- `max_replies_per_target_per_day`: per-author cap on replies

In `draft_only` mode, caps don't apply — the queue can grow indefinitely.

---

## Step 10 — Seed post topics

Topics are FIFO — the cron pops the oldest unused one each run. Seed multiple at once:

```bash
DASH=http://127.0.0.1:18790

curl -X POST $DASH/api/channels/x/topics \
  -H 'Content-Type: application/json' \
  -d '{"topics":[
    "Why AI clinical trials need deterministic engines",
    "What makes SDTM hard (and what does not)",
    "Hiring at Astraea — what a biometrics engineer looks like in 2026",
    "Ablation we ran on the SDTM mapper",
    "The QC step that catches 80% of submission issues"
  ]}'
```

List what's queued:

```bash
curl -s $DASH/api/channels/x/topics | jq
```

You can also append a single topic ad-hoc on the command line: `/x-post <topic>` from Telegram skips the queue entirely.

---

## Step 11 — First end-to-end test

```bash
DASH=http://127.0.0.1:18790
curl -s $DASH/api/channels/x/status | jq
```

Expected:
- `mode: { posts: "draft_only", replies: "draft_only" }`
- `paused: false`
- `postizConfigured: true`
- `queueDepth: 0`

Now in Telegram:

```
/x-status
   ─▶ same info as above

/x-post Building Astraea
   ─▶ Generates a draft. In draft_only mode it's queued, NOT sent.
       Reply shows "draft_kept (mode=draft_only)" + the draft text.

/x-mode posts approval
   ─▶ Flips posts to approval gate.

/x-post Hiring biometrics engineers
   ─▶ Generates AND asks you to approve in this same chat.
       You'll see "Send X post? <preview>" and an ID.

/approve
   ─▶ Approves the latest pending → Postiz schedules it → it appears on x.com.
```

Verify by opening the X account on x.com.

For replies:

```
/x-reply https://x.com/paulg/status/<some-tweet-id>
   ─▶ oembed-fetches the source tweet text, drafts a contextual reply,
       routes through current `replies` mode.
```

To take it fully autonomous:

```
/x-mode posts auto
   ─▶ /x-post will now post directly to X without asking,
       subject to rules.json validation and per-day caps.
```

---

## Step 12 — Schedule autonomous generation

Pick a cadence. Examples below post 3-4× per day at varied times to look human.

### Option A — openclaw CLI cron (recommended if you have it)

```bash
DASH=http://127.0.0.1:18790
curl -X POST $DASH/api/actions/cron \
  -H 'Content-Type: application/json' \
  -d '{"action":"add","schedule":"17 9,13,17,21 * * *","cmd":"curl -sX POST http://127.0.0.1:18790/api/channels/x/cron/post"}'
```

### Option B — plain crontab

```bash
crontab -e
```

Add:

```
17 9,13,17,21 * * * curl -sX POST http://127.0.0.1:18790/api/channels/x/cron/post >>/tmp/x-cron.log 2>&1
```

The cron pulls one fresh topic from `post-topics.jsonl` each run. When the queue is empty, the cron is a no-op. Re-seed topics whenever (`POST /api/channels/x/topics`).

---

## Step 13 — Run as LaunchAgents (production)

For unattended operation on the Mac mini:

### Dashboard

```bash
mkdir -p ~/Library/LaunchAgents

cat > ~/Library/LaunchAgents/ai.openclaw.dashboard.plist <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>           <string>ai.openclaw.dashboard</string>
  <key>ProgramArguments</key>
  <array>
    <string>/opt/homebrew/bin/npm</string>
    <string>start</string>
  </array>
  <key>WorkingDirectory</key><string>$HOME/code/openclaw-sacramento/dashboard</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>            <string>/opt/homebrew/bin:/usr/bin:/bin</string>
    <key>NODE_ENV</key>        <string>production</string>
    <key>PORT</key>            <string>18790</string>
    <!-- <key>POSTIZ_BASE_URL</key><string>https://postiz.your-domain.com</string> -->
  </dict>
  <key>RunAtLoad</key>       <true/>
  <key>KeepAlive</key>       <true/>
  <key>StandardOutPath</key> <string>/tmp/openclaw-dashboard.log</string>
  <key>StandardErrorPath</key><string>/tmp/openclaw-dashboard.err</string>
</dict>
</plist>
EOF

launchctl load -w ~/Library/LaunchAgents/ai.openclaw.dashboard.plist
```

### approval-bridge

```bash
cat > ~/Library/LaunchAgents/ai.openclaw.approval-bridge.plist <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>           <string>ai.openclaw.approval-bridge</string>
  <key>ProgramArguments</key>
  <array>
    <string>/opt/homebrew/bin/npm</string>
    <string>start</string>
  </array>
  <key>WorkingDirectory</key><string>$HOME/code/openclaw-sacramento/approval-bridge</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key><string>/opt/homebrew/bin:/usr/bin:/bin</string>
    <key>DASHBOARD_BASE</key><string>http://127.0.0.1:18790</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key>  <string>/tmp/openclaw-approval-bridge.log</string>
  <key>StandardErrorPath</key><string>/tmp/openclaw-approval-bridge.err</string>
</dict>
</plist>
EOF

launchctl load -w ~/Library/LaunchAgents/ai.openclaw.approval-bridge.plist
```

Verify both are running:

```bash
launchctl list | grep openclaw
lsof -i :18790 -i :18791
```

To restart after code changes:

```bash
launchctl unload ~/Library/LaunchAgents/ai.openclaw.dashboard.plist
launchctl load   ~/Library/LaunchAgents/ai.openclaw.dashboard.plist
```

---

## Operations cheat sheet

### Telegram commands

| Command | Effect |
|---------|--------|
| `/x-status` | modes, queue depth, last 3 sent, current errors |
| `/x-post <topic>` | generate one post on this topic now (overrides queue) |
| `/x-post` | generate one post pulling from the queued topics |
| `/x-reply <url>` | generate a reply to a tweet URL |
| `/x-mode posts <draft\|approval\|auto>` | set posts gate |
| `/x-mode replies <draft\|approval\|auto>` | set replies gate |
| `/x-pause` | stop all generation/posting (cron becomes a no-op) |
| `/x-resume` | resume |
| `/approve` / `/deny` | approve/deny the latest pending approval |
| `/list` | list all pending approvals across the system |
| `/help` / `/x-help` | command reference |

### REST API (from any machine on the LAN)

```bash
DASH=http://127.0.0.1:18790

curl $DASH/api/channels/x/status | jq
curl -X POST $DASH/api/channels/x/cron/post -H 'Content-Type: application/json' -d '{"count":1}'
curl -X POST $DASH/api/channels/x/cron/post -H 'Content-Type: application/json' -d '{"topic":"Specific topic","count":1}'
curl -X POST $DASH/api/channels/x/reply    -H 'Content-Type: application/json' -d '{"url":"https://x.com/<who>/status/<id>"}'
curl -X PUT  $DASH/api/channels/x/mode     -H 'Content-Type: application/json' -d '{"pipeline":"posts","mode":"approval"}'
curl -X PUT  $DASH/api/channels/x/mode     -H 'Content-Type: application/json' -d '{"paused":true}'
curl    -X POST $DASH/api/channels/x/topics -H 'Content-Type: application/json' -d '{"topics":["a","b","c"]}'
curl $DASH/api/channels/x/topics | jq
```

### Files (state lives here)

```
~/.openclaw/
├── openclaw.json                       # legacy fallback config
└── dashboard/channels/x/
    ├── voice/*.md                       # voice corpus (each file = one example tweet)
    ├── rules.json                       # max_length, banned_phrases, daily caps
    ├── mode.json                        # current gate per pipeline
    ├── paused.json                      # kill switch
    ├── post-topics.jsonl                # topic queue (FIFO)
    ├── queue.jsonl                      # pending items (drafts + awaiting approval)
    └── sent.jsonl                       # all posted items (audit trail)
```

---

## Troubleshooting

### `/x-post` returns "POSTIZ_API_KEY not configured"

```bash
security find-generic-password -s openclaw-dashboard -a POSTIZ_API_KEY -w
# If empty, add it (Step 3). Then restart the dashboard so the secret cache reloads.
launchctl unload ~/Library/LaunchAgents/ai.openclaw.dashboard.plist
launchctl load   ~/Library/LaunchAgents/ai.openclaw.dashboard.plist
```

### `/x-post` returns "no X integration found in Postiz"

You haven't connected an X account in Postiz yet. Open `http://localhost:5000` → Channels → Add → X → walk through OAuth.

### `/x-reply` returns "could not fetch tweet via oembed"

The tweet is private, deleted, age-restricted, or X is rate-limiting `publish.twitter.com`. Pass the text manually:

```bash
curl -X POST $DASH/api/channels/x/reply \
  -H 'Content-Type: application/json' \
  -d '{"url":"https://x.com/...","contextOverride":"<tweet text>","authorOverride":"handle"}'
```

### Bedrock 403 / model not found

Your AWS account doesn't have access to `us.anthropic.claude-sonnet-4-6`. Request access in **AWS Bedrock Console → Model access** for the Anthropic line. Or set `BEDROCK_MODEL_ID` to a model you do have:

```bash
launchctl setenv BEDROCK_MODEL_ID us.anthropic.claude-sonnet-4-5-20250929-v1:0
```

### Approval gate hangs forever

The approval-bridge isn't running or Telegram isn't reachable.

```bash
lsof -i :18791
tail -f /tmp/openclaw-approval-bridge.err
```

The bridge auto-denies after `APPROVAL_TIMEOUT_MS` (default 5 min).

### Generated tweets ignore the voice

Symptoms: output sounds generic-LLM, not like you.

Causes:
1. Fewer than 3 examples in `voice/` — drop more (15+ ideal).
2. Topics don't keyword-overlap voice examples → fallback path picks random examples → voice signal weakens. Solution: seed examples covering the topics you'll actually post about.
3. Bedrock model is generic — Sonnet 4.6 follows examples well; if you swapped to Haiku, voice match degrades.

Inspect what was selected: dashboard logs `examplesUsed: <count>` in the response from `/api/channels/x/reply` and `/api/channels/x/cron/post`.

### Postiz volume permissions error on Linux/CIFS

If you mount the volumes from a NAS, Postiz uploads need write access. Add `:rw,uid=$(id -u),gid=$(id -g)` to the volume line, or keep volumes Docker-managed (the default).

---

## Future: enable the auto-reply pipeline

Today the reply pipeline is **manual** — you paste a tweet URL via Telegram or REST. To run reply discovery on a schedule (find tweets to reply to from a list of @handles or keywords), you need read access to X. Pick one:

- **X API v2 Basic (~$200/mo)** — clean, ToS-compliant. Wire `dashboard/src/lib/x/reply-targets.ts` to call `tweets/search/recent` and `users/:id/tweets`.
- **XActions MCP server** ([github.com/nirholas/XActions](https://github.com/nirholas/XActions)) — open-source, free, ToS-grey but works without API. Run as an MCP server; the dashboard calls it for reads.

The plumbing slot exists at `dashboard/src/lib/x/reply-targets.ts`. A new cron route at `/api/channels/x/cron/reply` will mirror `cron/post` once the read source is wired. ETA ~1 day.

---

## Backing up / migrating to a new machine

```bash
# All operational state (voice, rules, queue, sent log, mode)
tar czf ~/openclaw-x-backup-$(date +%F).tgz ~/.openclaw/dashboard/channels/x

# Postiz Postgres + uploads
docker run --rm \
  -v postiz_postiz-pg:/data \
  -v $PWD:/backup alpine tar czf /backup/postiz-pg.tgz -C /data .
docker run --rm \
  -v postiz_postiz-uploads:/data \
  -v $PWD:/backup alpine tar czf /backup/postiz-uploads.tgz -C /data .
```

To restore on a new Mac: install prereqs (Step 1 prereqs), restore tarballs into the same paths, re-import keychain entries (Step 3), reconnect the X account in Postiz UI (OAuth tokens don't restore from tarball).

---

## Updating

When you pull new code:

```bash
cd ~/code/openclaw-sacramento
git pull
cd dashboard && npm install && npm run build
cd ../approval-bridge && npm install && npm run build
launchctl unload ~/Library/LaunchAgents/ai.openclaw.dashboard.plist
launchctl unload ~/Library/LaunchAgents/ai.openclaw.approval-bridge.plist
launchctl load   ~/Library/LaunchAgents/ai.openclaw.dashboard.plist
launchctl load   ~/Library/LaunchAgents/ai.openclaw.approval-bridge.plist
```

State in `~/.openclaw/dashboard/channels/x/` is preserved across updates.

---

## Quick reference

| Thing | Where |
|---|---|
| Postiz UI | http://localhost:5000 |
| Dashboard health | http://127.0.0.1:18790/api/health |
| X status JSON | http://127.0.0.1:18790/api/channels/x/status |
| Approval bridge | http://127.0.0.1:18791/approval |
| Dashboard logs | /tmp/openclaw-dashboard.{log,err} |
| Bridge logs | /tmp/openclaw-approval-bridge.{log,err} |
| Voice files | ~/.openclaw/dashboard/channels/x/voice/*.md |
| Rules | ~/.openclaw/dashboard/channels/x/rules.json |
| Queue | ~/.openclaw/dashboard/channels/x/queue.jsonl |
| Sent log | ~/.openclaw/dashboard/channels/x/sent.jsonl |
| Keychain service | `openclaw-dashboard` |

You're done. Send `/x-post Hello world` to your bot and watch it land on x.com.
