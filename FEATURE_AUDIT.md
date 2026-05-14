# Feature Audit — May 3 (PT) merge wave

Repo: `openclaw/pangyo`
Branch under audit: `origin/main` @ `8c50bd7`
Window: PRs #34 → #39, merged 2026-05-03 21:11 PT through 2026-05-04 00:49 PT.

This catalog is the source of truth for the overnight Codex Computer-Use pass
on `codex-fixes-3`. Every row was verified against current `origin/main` files
(not commit messages).

---

## Merge order (newest last)

| PR | SHA | Local time (PT) | Title | In scope tonight? |
|----|-----|------------------|-------|-------------------|
| #34 | `77050e7` | May 3 21:11 | feat(x-voice): VOICE pipeline + branch-wide audit/simplify | ✅ |
| #35 | `4d0af66` | May 3 22:12 | Stanford alumni bot + 101-bug audit fix + dedup waves 1 & 2 | ✅ |
| #36 | `5829eee` | May 3 23:34 | feat: hourly auto-deploy + audit-driven correctness pass | ✅ partial — install script is operator-only |
| #37 | `d823205` | May 4 00:41 | feat(email): personalized campaign source via Hunter + website + Qwen | ✅ |
| #38 | `0b59e58` | May 4 00:42 | Dashboard consolidation: 12 → 8 routes + 20-bug audit fix sweep | ⚠ partial — see drift note below |
| #39 | `8c50bd7` | May 4 00:49 | Fix huddle lifecycle and voice routing | ❌ EXCLUDED (the operator tested this all day) |

**Drift note for PR #38.** The PR title says 12 → 8 route consolidation, but
ground truth on `origin/main` is that the sidebar still ships 12 entries
(`dashboard/src/components/Sidebar.tsx:20–50`) and all 12 page directories
still exist (`dashboard/src/app/{actions,audit,email,knowledge,leads,linkedin,
schedule,sessions,settings,voice,x}` + `page.tsx`). `next.config.ts` has no
`redirects` block. Either the consolidation merged and was reverted by a later
PR (#39 history doesn't show it), or only the bug-fix half of #38 stuck. The
runbook treats the **current 12-route shape as canonical** and tests that.

**WONTFIX — 2026-05-11 (Plan F Task 8).** Decision: accept the
12-route shape as canonical and close the drift.

Rationale:
- Finishing the 8-route consolidation would touch a wide blast radius
  (sidebar rewrite, redirect chain, ~12 page files, all link targets in
  components and tests).
- `codex-fixes-9` (PR #58) already restored the `/settings?tab=api` and
  `/settings?tab=agents` surfaces that depend on the multi-route shape
  (BUG-072), so the user-visible product is currently consistent at 12
  routes.
- No BUG_AUDIT row depends on the consolidation landing.
- A future product-driven nav-rework can revisit; until then this
  drift is closed.

---

## High-level feature inventory

### A. VOICE pipeline (PR #34) — X-likes → Qwen → drafts → approval gate

**Goal.** Auto-draft tweets in the operator's voice by scraping his liked tweets,
storing them as a knowledge base, few-shotting Qwen-72B against that KB, and
queuing the candidates for one-click approval before they go through the
existing X gate / pacer / browser sender.

**Surfaces (verified):**
- UI section: `VoiceSection` (`dashboard/src/components/channels/VoiceSection.tsx:58`)
  rendered at the bottom of the **X channel page** (`/x` →
  `XPageClient.tsx:42`). It is *not* on `/voice` — `/voice` is the huddle/voice-routing UI.
- API routes: `/api/x-likes/{drafts,kb,run,settings}`
  (`dashboard/src/app/api/x-likes/`).
- Lib: `dashboard/src/lib/x-likes/` — `scraper.ts`, `store.ts`, `filters.ts`,
  `h100-client.ts`, `flows.ts`, `types.ts`.
- Two registered cron flows (`dashboard/src/lib/flows/registry.ts`):
  - `x_likes_poll` — `0 */6 * * *` (every 6h)
  - `x_drafts_generate` — `0 6 * * *` (daily 6am)
- Same-origin CSRF, no token required (browser-driven from VoiceSection).

**Data flow:**

```
Playwright /i/likes scrape →  ~/.openclaw/dashboard/x-likes/likes.jsonl
                            →  dedupe + filters (no @, no URL, no #, ≥20ch)
                            →  KB INCLUDED entries
                            →  Qwen-72B few-shot (30-shot per call)
                            →  drafts.jsonl (pending)
                            →  [UI approval click]
                            →  X gate enqueue (kind:"voice")
                            →  pacer → browser sender → real X post
```

**Status:** code complete + tests green. **Will fail at runtime** because
`LAMBDA_BASE_URL` defaults to empty string (`dashboard/src/lib/env.ts:59`)
and `automations.json` does not have `x_likes_poll` / `x_drafts_generate`
enabled by default. See `WIRING_TODO.md` row §1.

---

### B. Stanford alumni bot (PR #35) — SUNet auth + name→email + Telegram notify

**Goal.** Persistent Playwright session against the Stanford alumni directory.
One-time SUNet+2FA login (headed). After that, headless `bun
scripts/stanford-lookup.ts -- "<name>"` returns the alumni email and pings
Telegram.

**Surfaces (verified):**
- CLI scripts in `dashboard/scripts/`: `stanford-login.ts`,
  `stanford-discover.ts`, `stanford-lookup.ts`. Wired in `package.json` as
  `stanford:login`, `stanford:discover`, `stanford:lookup`.
- Lib: `dashboard/src/lib/stanford-alumni-bot/` — `login.ts`, `search.ts`,
  `parse.ts`, `notify.ts`, `playwright-driver.ts`, `cooldown.ts`,
  `selectors.ts`.
- Profile lives at `~/.openclaw/dashboard/playwright/stanford-profile`.
- Telegram notify uses `TELEGRAM_BOT_TOKEN`.

**Status:** code complete + tests green. **No UI button, no scheduled flow,
no API route.** It is CLI-only. Telegram notify silently no-ops without the
token. See `WIRING_TODO.md` row §2.

---

### C. Dashboard session auth (PR #35, security stream)

**Goal.** Add bearer-token login + signed cookie session so the dashboard's
Next.js routes can be safely exposed on the LAN. Tighten existing route-auth.

**Surfaces (verified):**
- New route: `POST /api/auth/login`
  (`dashboard/src/app/api/auth/login/route.ts`).
- Lib: `auth-helpers.ts`, `dashboard-session.ts`, `request-auth.ts`,
  `route-auth.ts`, `proxy.ts`.
- Cookie: HttpOnly, SameSite=Strict, HMAC-signed with `OPENCLAW_TOKEN` (or a
  random nonce in dev mode).
- Dev shortcut: when `OPENCLAW_LOCAL_TRUSTED=true` (set by `npm run dev`), the
  proxy auto-issues a session cookie at boot.

**Status:** wired and on by default in dev. **Production hardening note:**
without `OPENCLAW_TOKEN` set, sessions are signed with a per-process random
nonce, so multi-process or cross-restart sessions break. Fine for one-Mac
local; not for LAN deploy.

---

### D. Hourly auto-deploy (PR #36) — main → build → kickstart

**Goal.** Production install pattern — two LaunchAgents (long-running
dashboard + hourly cron) keep `~/.openclaw/deploy/openclaw` in sync with
`origin/main`, rebuild, and `launchctl kickstart` the dashboard.

**Surfaces (verified):**
- Bootstrap script: `dashboard/scripts/install-auto-deploy.sh` (one-time
  operator action; modifies `~/Library/LaunchAgents` + macOS Keychain).
- Hourly script: `dashboard/scripts/auto-deploy.sh`.
- Plist templates: `approval-bridge/launch-agents/templates/{
  ai.openclaw.auto-deploy.plist.template,
  ai.openclaw.dashboard.plist.template,
  dashboard-launcher.sh.template }`.
- API routes: `/api/auto-deploy/{status,run,pause,resume}`.
- Settings tab UI surface for status + manual deploy button (mentioned in PR
  body but **the AutoDeployPanel component is NOT present** in
  `dashboard/src/components/settings/` on this branch — settings page on
  `origin/main` is still 1.4 KB and reads only the existing channels/health
  data; see `dashboard/src/app/settings/page.tsx`). Treat the panel as code on
  the API side only and surface deploy status by calling
  `GET /api/auto-deploy/status` directly. → tracked in `WIRING_TODO.md` row §3.
- Smoke shell tests: `dashboard/scripts/__tests__/{auto-deploy.smoke.sh,
  install-auto-deploy.smoke.sh, pollers.smoke.sh}`.

**Status:** install script is **operator-only and out-of-scope tonight**
(modifies user's launchd + Keychain). API routes are runtime-testable behind
`APPROVAL_BRIDGE_TOKEN` (stored in Keychain item `APPROVAL_BRIDGE_TOKEN`). See
`WIRING_TODO.md` row §3.

---

### E. Email campaign source (PR #37) — Hunter + website + Qwen personalization

**Goal.** A new outbound source kind for the pacer: upload a CSV of targets,
enrich each row with Hunter.io (company domain, headcount, vertical) + a
plain-fetch website scrape, then have Qwen-72B substitute it into a template
to draft a personalized email body per recipient.

**Surfaces (verified):**
- Pacer source kind: `email-campaign` registered alongside `csv`, `leads`,
  `ai-prompt` (`dashboard/src/lib/pacer/sources/email-campaign.ts`).
- Lib:
  - `dashboard/src/lib/email/campaign-draft.ts` — Qwen prompt + template substitution.
  - `dashboard/src/lib/email/ai-draft.ts` — base draft helper.
  - `dashboard/src/lib/leads/hunter.ts` — Hunter.io client.
  - (No `lib/web/scrape-website.ts` on current main — PR audit caller hallucinated. The plain-fetch scrape lives inline inside `email-campaign.ts`.)
- API routes: `POST /api/channels/email/source/import` (CSV upload),
  `POST /api/channels/email/source/refresh` (re-research one row).
- Output: `~/Documents/openclaw-runs/campaigns/<slug>/` (drafts + annotated CSV + research log).

**Status:** code complete + tests green. **Will silently no-op without
`HUNTER_API_KEY` and `LAMBDA_API_KEY`/`LAMBDA_BASE_URL`.** Neither is in
`openclaw.example.json`. The campaign source draft enqueueing path needs a
manual smoke. See `WIRING_TODO.md` row §4.

---

### F. Email lead sweep (existing flow, hardened in #34/#35)

**Goal.** Every 15 min: read Outlook inbox, classify with Bedrock, surface
real leads on `/leads` with drafted replies. Telegram pushes high-confidence
ones. Never auto-sends.

**Surfaces:**
- Flow: `email_lead_sweep` (`dashboard/src/lib/flows/email-lead-sweep.ts`),
  default cron `*/15 * * * *`.
- Lib: `dashboard/src/lib/leads/{classifier,db,sweep,inbox-reader,telegram-notify,
  hunter,alumni-contacts,alumni-lookup,mute,health-probe}.ts`.

**Status:** wired but **needs Outlook OAuth login** (separate runbook —
operator-only). Without it, sweep returns "no inbox" and stops.

---

### G. LinkedIn pollers (existing flows, hardened in #34/#35)

- `linkedin_acceptance` (every 30 min) — reconcile sent invites.
- `linkedin_replies` (every 2h) — alert on inbound DMs from known targets.

Both depend on a logged-in Playwright LinkedIn profile at
`~/.openclaw/dashboard/playwright/linkedin-profile`. **Excluded from the
overnight run** — the manual login click is what Codex can't do solo, and
the operator already explicitly excluded LinkedIn from the previous codex-fixes-deeper
pass for the same reason.

---

### H. Other registered flows (no new code in this wave but listed for runbook scope)

| Flow | Cron | Notes |
|------|------|-------|
| `daily_brief` | `0 8 * * *` | Last-24h summary to Telegram. |
| `screenshot_regression` | `0 * * * *` | Hashes dashboard pages vs baselines. |
| `triage_pr_comments` | `*/15 * * * *` | Calls `gh` + Claude Code. |
| `self_check` | `0 3 * * *` | Self-healing regression sweep. |
| `memory_audit` | `*/15 * * * *` | RSS / heap snapshot to history.jsonl. |
| `sweep_tool_failures` | `0 */6 * * *` | Cluster `tool_result.ok=false`. |
| `bug_to_fix` | chat-only | gbrain dup check + ship_via_claude_code. |
| `research_then_brief` | chat-only | Long prompt → research note → gbrain. |
| `ship_via_claude_code` | chat-only | Prompt → workspace → PR → review. |
| `ship_via_codex_use` | chat-only | Prompt → /codex-use runbook → PR. |

The runbook tests each of these via its **manual trigger endpoint**
(`POST /api/flows/<name>`) with a small payload, never with the full real cron
behavior, to keep it Class A.

---

### I. Approval-bridge changes (PR #34 + #35)

- `approval-bridge/src/telegram.ts` (+179 lines) — voice-control + cursor + per-channel routing.
- `approval-bridge/src/telegram-loop.ts` — long-poll loop, cursor persistence.
- `approval-bridge/src/voice-control.ts` — `/voice on` / `/voice off` toggle.
- `approval-bridge/src/willow-direct-openclaw.ts`, `willow-trigger.ts` — Willow voice trigger glue.
- `approval-bridge/src/config.ts` (+ `secrets.ts`) — Keychain-backed secrets validator.
- New tests: `db-expire-pending`, `secrets-validation`, `server-notify-isolation`.

**Status:** approval-bridge is a separate process (port 18792, run via tsx).
Tested via gate workflows G-001..G-006 (typecheck / vitest / curl /health).
**Live Telegram commands are out-of-scope** — the operator not at desk to drive his
phone. The bot itself can be smoke-tested without sending messages.

---

### J. Dashboard housekeeping (PR #34 + #35 + #38 partial)

Carried into `origin/main` even where the bigger consolidation didn't stick:

- New libraries: `process-lock.ts`, `rate-limit.ts`, `with-timeout.ts`,
  `safe-num.ts`, `file-lock.ts` rewrite, `jsonl-store.ts`,
  `memory-control.ts`.
- Audit panel, Leads panel, Email client, Permission toggle UI fixes.
- Email AI-draft prompt build (`lib/email/ai-draft.ts`).
- X gate / x-selectors hardening (`lib/x/{gate,oembed,rules,x-selectors}.ts`).
- 60+ new __tests__ files added across `lib/`, `tests/`, and `app/api/auth/`.
  All currently green (`bun run test` per `package.json:8`).

These are tested implicitly via the gate workflows (G-001 = `bun test`,
G-002 = `bun run test:vitest`, G-003 = `bun run build`, etc.). No row-by-row
runbook entry.

---

## What this audit explicitly does NOT cover

- Anything in PR #39 (huddle lifecycle + voice routing). the operator tested all day,
  uploads happening on the Mac Mini.
- LinkedIn end-to-end (manual browser login required).
- Outlook inbox end-to-end (OAuth required).
- The actual posting of public X tweets (all VOICE drafts stay pending; gate
  approval click is excluded as Class C destructive).
- LaunchAgent install (Class C — mutates user's launchd + Keychain).

---

## Cross-references

- Per-PR wiring details: `WIRING_TODO.md`
- Codex test coverage map: `codex_workflows_codex-fixes-3.md`
- Codex orchestration runbook: `codex_runbook_codex-fixes-3.md`
- Pre-existing runbooks for context: `codex_runbook_codex-fixes.md`,
  `codex_runbook_codex-fixes-deeper.md`.
