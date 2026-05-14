# OpenClaw architecture — what runs where, and why

For Codex orientation. Treat this as the canonical map; if `FEATURE_AUDIT.md`
disagrees, this file wins (it documents structure, not features).

> **Engineers walking into the repo cold:** start here, then read
> [`docs/superpowers/plans/2026-05-11-tech-debt-OVERVIEW.md`](docs/superpowers/plans/2026-05-11-tech-debt-OVERVIEW.md)
> for the current tech-debt landscape (six parallel plans A–F drain
> BUG_AUDIT.md + the audit MDs).

```
                            ┌────────────────────────┐
                            │   Browser (mac/phone)  │
                            └────────────┬───────────┘
                                         │ http
                                         ▼
                       ┌─────────────────────────────────┐
                       │  Next.js dashboard  :18790      │  ← LaunchAgent
                       │  (this repo, dashboard/)        │     ai.openclaw.dashboard
                       │                                 │
                       │  - app routes (12 pages)        │
                       │  - api routes (~80)             │
                       │  - playwright spawner           │
                       │  - flow scheduler (in-process)  │
                       └────┬────────────┬──────────────┘
                            │ ws (Bearer) │ ipc / spawn
                            ▼             ▼
            ┌──────────────────┐    ┌────────────────────────┐
            │  OpenClaw        │    │  approval-bridge :18792│  ← LaunchAgent
            │  gateway :18789  │    │  (this repo,           │     ai.openclaw.approval-bridge
            │  (npm openclaw)  │    │   approval-bridge/)    │
            │                  │    │                        │
            │  RPC: sessions.*,│    │  - Telegram long-poll  │
            │  chat.send,      │    │  - phone-huddle wake   │
            │  cron.add        │    │  - Willow voice trigger│
            └────────┬─────────┘    │  - HMAC bridge token   │
                     │              └─────────┬──────────────┘
                     │ tails                  │ shell exec
                     ▼                        ▼
        ┌──────────────────────────┐    ┌──────────────────────┐
        │  ~/.openclaw/agents/...  │    │  Slack/Willow/Phone  │
        │  /sessions/*.jsonl       │    │  GUI surfaces        │
        └────────┬─────────────────┘    │  (huddle — excluded  │
                 │                      │   from this runbook) │
                 ▼                      └──────────────────────┘
   ┌─────────────────────────┐
   │  Mem0 (in dashboard pid)│
   └────────┬────────────────┘
            ▼
   ┌─────────────────────────┐
   │  Qdrant :6333           │  ← LaunchAgent (homebrew)
   │  vector store           │
   └─────────────────────────┘
```

## Processes (LaunchAgents)

| Label | Owns | Port | Source |
|-------|------|------|--------|
| `ai.openclaw.dashboard` | Next dev/start, in-process scheduler, in-process Mem0 | 18790 | `dashboard/` |
| `ai.openclaw.auto-deploy` | Hourly `git fetch` + `npm run build` + `kickstart dashboard` | — | `dashboard/scripts/auto-deploy.sh` |
| `ai.openclaw.approval-bridge` | Telegram poller, HTTP API for huddle wake / approve | 18792 | `approval-bridge/` |
| `ai.openclaw.slack-mirror` | Tails Slack webapp log; on huddle event, wakes bridge | — | `approval-bridge/launch-agents/` |
| (external) `qdrant` | Vector store for KG | 6333 | `brew install qdrant` |
| (external) `openclaw` gateway | WebSocket RPC, agent orchestration | 18789 | npm package, not this repo |

## Where state lives

```
~/.openclaw/
├── openclaw.json                       # gateway URL, tokens, plugin config
├── agents/main/sessions/*.jsonl        # raw session transcripts (gateway writes; dashboard tails)
├── deploy/openclaw/                    # auto-deploy clone (hard-reset hourly)
├── dashboard/
│   ├── automations.json                # which flows are enabled, their crons
│   ├── audit.sqlite                    # audit log (capture/* events)
│   ├── deploy-status.json              # last auto-deploy outcome (UI reads)
│   ├── x-likes/                        # JSONL store: likes, kb, drafts, settings
│   └── playwright/
│       ├── x-profile/                  # logged-in X session
│       ├── linkedin-profile/           # logged-in LinkedIn session
│       └── stanford-profile/           # logged-in Stanford alumni session
├── logs/
│   ├── dashboard.log + .err.log
│   ├── approval-bridge.log + .err.log
│   └── auto-deploy.log
├── memory-audit/history.jsonl          # memory_audit flow output (append-only)
├── screenshot-baselines/               # screenshot_regression flow baselines
└── codex-fixes-3/                      # this runbook's QA artifacts (gitignored, in repo .context)
~/Documents/openclaw-runs/
└── campaigns/<slug>/                   # email-campaign source output (drafts + annotated CSV)
~/.gbrain/brain.pglite/                 # gbrain knowledge graph (PGLite)
```

## Tokens & secrets (Keychain — service `openclaw-dashboard`)

| Account | Used by | Required? |
|---------|---------|-----------|
| `APPROVAL_BRIDGE_TOKEN` | bridge HTTP auth, dashboard → bridge calls | yes (auto-generated by install scripts) |
| `OPENCLAW_TOKEN` | dashboard cookie signing, gateway WS auth | yes for production; dev fallback to random nonce |
| `LAMBDA_API_KEY` | VOICE Qwen client, email-campaign drafts | for those features |
| `LAMBDA_BASE_URL` | same | for those features (default empty = broken) |
| `LAMBDA_MODEL` | same | optional (default Qwen2.5-72B-Instruct-AWQ) |
| `HUNTER_API_KEY` | email-campaign Hunter enrichment | for that feature |
| `TELEGRAM_BOT_TOKEN` | bridge polling, dashboard notify, Stanford alerts | optional (no-op without) |

Read with: `security find-generic-password -a "$USER" -s <ACCOUNT> -w`

Write with: `security add-generic-password -U -a "$USER" -s <ACCOUNT> -w '<value>'`

## Networking

All bound to `127.0.0.1` by default. To expose on LAN, set `BIND=0.0.0.0` in
the LaunchAgent plist's `EnvironmentVariables` and restart.

The dashboard's `next.config.ts` lists allowed dev origins:
`127.0.0.1`, `localhost`, `::1` only. Adding a LAN host requires another entry.

## Dashboard internals (the part Codex changes most)

```
dashboard/src/
├── app/                       # Next 16 app router
│   ├── api/                   # ~80 route handlers
│   │   ├── auth/login/        # PR #35 — bearer → cookie
│   │   ├── auto-deploy/       # PR #36 — status/run/pause/resume
│   │   ├── channels/email/    # PR #37 — campaign source import/refresh
│   │   ├── channels/x/        # X channel + draft + reply + post-delete
│   │   ├── x-likes/           # PR #34 — VOICE pipeline (drafts/kb/run/settings)
│   │   ├── flows/[name]/      # generic flow trigger (manual cron)
│   │   ├── flows/automations/ # enable/disable cron
│   │   ├── kg/                # knowledge graph (mem0/qdrant)
│   │   └── ...                # health, capture, audit, voice/state, leads, notify, …
│   └── <page>/page.tsx        # 12 pages (see Sidebar.tsx)
├── components/                # React UI
│   ├── channels/              # ChannelPageShell, EmailPageClient, XPageClient, VoiceSection (X-likes)
│   ├── settings/              # SettingsClient, channel cards
│   ├── audit/, schedule/, ...
├── lib/
│   ├── flows/                 # registered flow handlers + scheduler + registry
│   │   ├── registry.ts        # 14 flows registered here (see FEATURE_AUDIT §H)
│   │   ├── scheduler.ts       # in-process cron loop
│   │   └── automations-config.ts
│   ├── x-likes/               # VOICE: scraper, store, filters, h100-client, flows
│   ├── stanford-alumni-bot/   # SUNet auth + lookup
│   ├── leads/                 # classifier, db, sweep, hunter, alumni-contacts/lookup, telegram-notify
│   ├── linkedin-bot/          # acceptance, replies, sender-lock, login, post
│   ├── email/                 # ai-draft, campaign-draft (Qwen prompt)
│   ├── pacer/                 # outbound queue + sources (csv, leads, ai-prompt, email-campaign, worker)
│   ├── permission-watcher/    # auto-approve / auto-deny based on rules
│   ├── x/                     # gate (publish guard), oembed, rules, x-selectors
│   ├── env.ts                 # env var resolution + Keychain fallback
│   ├── secrets.ts             # Keychain read helpers
│   ├── route-auth.ts          # cookie + bearer auth gate
│   ├── proxy.ts               # dev-mode auto-cookie issuer
│   ├── audit-log.ts           # SQLite append-only log
│   ├── jsonl-store.ts         # generic JSONL append + iterate (used by x-likes)
│   ├── file-lock.ts           # advisory mutex on a path
│   ├── process-lock.ts        # PID-file mutex on a name
│   ├── rate-limit.ts          # IP rate limiting (fixed window)
│   ├── with-timeout.ts        # promise timeout helper
│   └── ...                    # +many tactical helpers
└── tests/                     # both bun:test and vitest suites
    ├── *.test.ts/.tsx
    └── (also under each lib/<area>/__tests__/)
```

## How a request flows (example: VOICE draft generate)

1. User clicks "Generate now" in `VoiceSection` on `/x`.
2. Browser POSTs `/api/x-likes/run?action=generate` with same-origin cookie.
3. `route.ts` calls `route-auth.ts` (passes — same-origin from `127.0.0.1`).
4. Calls `flows.ts:generateAndAppendDrafts({n})`.
5. `flows.ts` reads KB from `store.ts` (JSONL under `~/.openclaw/dashboard/x-likes/kb.jsonl`).
6. Filters to INCLUDED entries via `filters.ts`.
7. Builds a 30-shot prompt and calls `h100-client.ts:generate()`.
8. `h100-client.ts` reads `LAMBDA_BASE_URL` + `LAMBDA_API_KEY` from `env.ts` (which falls back to `secrets.ts` → Keychain).
9. POSTs to `${LAMBDA_BASE_URL}/chat/completions` with `model: LAMBDA_MODEL`.
10. Response → filter again (length, no @, no URL, no #) → append to `drafts.jsonl` with `status:"pending"`.
11. Route returns `{ generated: N, ids: [...] }`.
12. `VoiceSection` polls `/api/x-likes/drafts` and renders new rows.

When Codex sees "Lambda 401" in the logs, the chain breaks at step 8/9 — fix
by setting `LAMBDA_API_KEY` in Keychain (see `ENV_REFERENCE.md`).

## Test surfaces

| Suite | Command | What it covers |
|-------|---------|----------------|
| Dashboard bun:test | `cd dashboard && bun run test` | `lib/__tests__`, `lib/channels`, `lib/flows`, `lib/linkedin-bot`, `lib/pacer`, `lib/permission-watcher`, `server`, `hooks`, `tests/*.test.ts(x)`, `app/api/auth` + leads vitest |
| Dashboard vitest | `cd dashboard && bun run test:vitest` | `lib/leads`, `lib/stanford-alumni-bot`, `lib/channels/__tests__/x-browser-delete.test.ts` |
| Dashboard build | `cd dashboard && bun run build` | full Next compile |
| Bridge typecheck | `cd approval-bridge && bun run typecheck` | TypeScript |
| Bridge tests | `cd approval-bridge && bun run test` | vitest |
| Bridge build | `cd approval-bridge && bun run build` | tsc |
| Smoke shells | `bash dashboard/scripts/__tests__/*.smoke.sh` | install/auto-deploy/pollers smoke (do not actually deploy) |

The `Lane C` gates in the runbook (G-001..G-006) cover all of these.
