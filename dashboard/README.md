# OpenClaw Dashboard

A local-only Next.js control surface for the OpenClaw orchestrator running on
this Mac. It serves a polished UI at `http://127.0.0.1:18790`, talks to the
gateway over WebSocket RPC, tails session jsonl files into a Mem0 + Qdrant
knowledge graph, and surfaces it as a force-directed graph so the agent can
recall "what did I do for X?" without re-reading raw transcripts. It lives
beside the bundled OpenClaw UI (port 18789) instead of replacing it, so
`openclaw update` is safe.

## Run it locally

Dev server (hot reload):

```bash
cd ~/.openclaw/dashboard
npm install
npm run dev
```

Production:

```bash
cd ~/.openclaw/dashboard
npm run build
npm start -- -p 18790
```

Run as a LaunchAgent with hourly auto-deploy (recommended):

```bash
# One-time bootstrap. Clones into ~/.openclaw/deploy/openclaw, installs
# both LaunchAgents (long-running dashboard + hourly auto-deploy cron),
# and runs the first build.
bash dashboard/scripts/install-auto-deploy.sh
```

After that, every hour the auto-deploy LaunchAgent fetches `main` from
GitHub, rebuilds, and `launchctl kickstart`s the dashboard. Status is
visible in the UI:

- **Top-bar pill** shows the current short SHA. Hover for branch + commit
  date. Click to jump to the panel.
- **Settings → Advanced → Auto-Deploy** shows the current build,
  last-deploy status (success / failed / running), the schedule, the last
  20 lines of `auto-deploy.log`, and three buttons: **Deploy now**,
  **Pause**, **Resume**.

Manual controls:

```bash
# Force a deploy now (also available as a button in the panel)
bash ~/.openclaw/deploy/openclaw/dashboard/scripts/auto-deploy.sh

# Pause / resume the hourly cron
launchctl bootout    gui/$(id -u)/ai.openclaw.auto-deploy
launchctl bootstrap  gui/$(id -u) ~/Library/LaunchAgents/ai.openclaw.auto-deploy.plist

# Hot reload after a code change (without waiting for the cron)
launchctl kickstart -k gui/$(id -u)/ai.openclaw.dashboard

# Tail logs
tail -f ~/.openclaw/logs/dashboard.log ~/.openclaw/logs/dashboard.err.log
tail -f ~/.openclaw/logs/auto-deploy.log
```

Open `http://127.0.0.1:18790/` in any browser. To reach it from your phone on
the same wifi, set `BIND=0.0.0.0` in the LaunchAgent plist and visit
`http://<this-mac>.local:18790/`.

## What it talks to

| Port | Service                | Where                                      |
|------|------------------------|--------------------------------------------|
| 18790 | This dashboard        | `127.0.0.1` (or `0.0.0.0` for LAN)         |
<!-- Gateway port 18789 is the OpenClaw orchestrator's WebSocket RPC endpoint;
     it is owned by the bundled OpenClaw process (not this dashboard) and the
     dashboard connects to it as a client using a Bearer token from
     ~/.openclaw/openclaw.json. Keep it bound to 127.0.0.1 — exposing it on
     the LAN would leak full agent control to anyone on the network. -->
| 18789 | OpenClaw gateway (WS) | `ws://127.0.0.1:18789`, Bearer token auth   |
| 6333  | Qdrant (vectors)      | `http://127.0.0.1:6333`                    |

The dashboard process is the single brain: it owns the WS RPC client, tails
`~/.openclaw/agents/main/sessions/*.jsonl`, ingests events into Mem0 backed by
Qdrant, and serves the UI. Tokens come from `~/.openclaw/openclaw.json` or
overrides in the LaunchAgent's `EnvironmentVariables`.

## Architecture

```
                                Browser (Mac or phone over LAN)
                                          │
                                          ▼
                ┌─────────────────────────────────────────────┐
                │  Next.js dashboard  (:18790, LaunchAgent)   │
                │                                             │
                │  /  /actions  /knowledge  /campaigns        │
                │  /sessions  /settings                       │
                │                                             │
                │  ── API routes (route handlers) ──          │
                │  /api/chat   /api/actions/[type]            │
                │  /api/kg/search   /api/kg/graph             │
                │  /api/sessions   /api/capture               │
                └──────┬────────────────────┬─────────────────┘
                       │                    │
        WS RPC         │                    │  in-process
        (auth: Bearer) │                    │  npm: mem0ai
                       ▼                    ▼
        ┌──────────────────────┐    ┌──────────────────────┐
        │  OpenClaw gateway    │    │   Mem0 OpenMemory    │
        │  ws://127.0.0.1:18789│    │   (Node, in-process) │
        │  RPC: sessions.*,    │    └──────────┬───────────┘
        │       chat.send,     │               │
        │       sessions_spawn │               ▼
        │       cron.add ...   │    ┌──────────────────────┐
        └──────────┬───────────┘    │  Qdrant (LaunchAgent)│
                   │                │  vectors @ :6333     │
                   ▼                └──────────────────────┘
        ┌────────────────────────────────────┐
        │ ~/.openclaw/agents/main/sessions/  │
        │   *.jsonl   ← chokidar tail        │
        └────────────────┬───────────────────┘
                         │  every event
                         ▼
                  mem0.add({...})
```

## Pages

- `/` — chat panel plus live system, channel, knowledge, and action status.
- `/email` — inbox todos, outbound queue, draft maker, and campaign review.
- `/drafts` — cross-channel draft review surface.
- `/linkedin` — campaign controls, current outgoing, replies, and DMs.
- `/x` — posting queue, compose tools, mentions, and replies.
- `/voice` — voice pipeline state and rules.
- `/origami` — lead-generation run setup and run history.
- `/knowledge` — Mem0/Qdrant search, facts, and graph view.
- `/history` — events, transcripts, scheduled jobs, and audit filters.
- `/settings` — appearance, permissions, reconciliation, auto-deploy, and advanced system status.

## Capture API

Anything in OpenClaw can POST a one-liner so it lands in the knowledge graph:

```bash
curl -s -X POST http://127.0.0.1:18790/api/capture \
  -H "Content-Type: application/json" \
  -d '{"text":"decided to ship dashboard v1","actor":"agent","actionType":"decision"}'
```

Recall:

```bash
curl -s "http://127.0.0.1:18790/api/kg/search?q=dashboard&limit=10"
```

The `daily-log` skill already calls `/api/capture` on every `append`, so daily
notes double as KG episodes.

## Disable / uninstall

```bash
# Stop and remove the LaunchAgents
launchctl bootout gui/$(id -u)/ai.openclaw.dashboard
launchctl bootout gui/$(id -u)/ai.openclaw.qdrant

# Remove the plists (optional — keeps them out of next reboot)
rm ~/Library/LaunchAgents/ai.openclaw.dashboard.plist
rm ~/Library/LaunchAgents/ai.openclaw.qdrant.plist

# Drop the dashboard block from openclaw.json (the gateway still works without it)
python3 -c 'import json,sys; p="~/.openclaw/openclaw.json"; d=json.load(open(p)); d.pop("dashboard",None); json.dump(d,open(p,"w"),indent=2)'

# Wipe the vector store + audit DB
rm -rf ~/.openclaw/dashboard/.qdrant ~/.openclaw/dashboard/audit.sqlite
```

The bundled OpenClaw UI at `127.0.0.1:18789` is unaffected — this dashboard
runs alongside it, never instead of it.
