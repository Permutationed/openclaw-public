# Astraea / OpenClaw — Contractor Handoff Pack

Start here. Each numbered file below is a self-contained feature dossier
designed for someone with **zero prior context** to pick up, finish what's
broken, and stress-test it.

Every file follows the same shape:
- TL;DR (5 bullets)
- Per-sub-feature: goal · files (path:line) · APIs/commands · what works ·
  what's broken · env/secrets · how to run locally · 3–5 stress-test
  scenarios · open questions
- Cross-cutting concerns
- Suggested order of attack

Claims are grounded in file:line against the current code. Where the
existing audit MDs at repo root (`FEATURE_AUDIT.md`, `BUG_AUDIT.md`,
`WIRING_TODO.md`, `KNOWN_ISSUES.md`, `MEMORY_AUDIT.md`, `FIX_AUDIT.md`,
`ENV_REFERENCE.md`, `ARCHITECTURE.md`) disagree with current code, the
dossier trusts the code.

---

## Out of scope for this engagement

The following subprojects have been **removed** from this repo. Do not
work on them or anything that depends on them:

- ~~`approval-bridge/`~~ — Telegram long-poll, Slack mirror, Willow voice,
  phone-huddle wake. Out of scope.
- ~~`nightly-audit/`~~ — launchd-driven nightly audit + Telegram digest.
  Out of scope.
- ~~`transfer-mcp/`~~ — stdio MCP server for cross-machine session
  transfer (Telegram-backed pickup). Out of scope.
- ~~`workspace/`~~ — Agent persona files for a separate remote runtime.
  Out of scope.
- ~~Stanford alumni bot~~ (`dashboard/src/lib/stanford-alumni-bot/`,
  `dashboard/scripts/stanford-*.ts`) — deleted; SUNet-credential
  capability not exposed.

The dashboard still contains a thin client wrapper
(`dashboard/src/lib/approval-bridge.ts`) that calls the bridge over HTTP.
**Do not implement or stress-test it.** Features that depend on it will
no-op without the bridge running, and that's acceptable.

## Feature dossiers (in scope)

| # | File | Domain | Verdict |
|---|------|--------|---------|
| **01** | [`01-EMAIL.md`](01-EMAIL.md) | Email — inbox sweep, AI draft, campaign source, /email page | Broken. Root cause: Outlook integration is AppleScript-against-Outlook-Classic-for-Mac; advertised OAuth env vars are unused. Two parallel campaign systems unaware of each other. Scheduled-send executor missing. |
| **02** | [`02-LINKEDIN.md`](02-LINKEDIN.md) | LinkedIn — login, acceptance poller, replies, post, send | Backend fully wired (3 flows + APIs + Playwright session). `/linkedin` page mounts a `PassiveLinkedInPanel` placeholder; every real tab component exists but is imported nowhere. Auto-withdraw safeguard logic references never-populated fields. |
| **03** | [`03-X-VOICE.md`](03-X-VOICE.md) | X channel + VOICE drafts pipeline (x-likes → Qwen → drafts) | `LAMBDA_BASE_URL` defaults empty (`env.ts:129`) → OpenAI SDK rejects → 503 on every Qwen call. Both x-likes cron flows disabled by default. `VoiceSection` is orphan code — no longer mounted on `/x`. Approval defaults to `draft_only`. |
| **05** | [`05-FRONTEND.md`](05-FRONTEND.md) | Next.js dashboard chrome — 10 pages + 4 redirects, auth, sidebar | 9 working with per-page bugs, 1 hard stub (`/linkedin`), several render-empty-by-design (`/knowledge` graph loaders not implemented). CSRF gap in `request-auth.ts:18-26` still unfixed. |
| **06** | [`06-KNOWLEDGE-MEMORY.md`](06-KNOWLEDGE-MEMORY.md) | Mem0 shim, Qdrant, gbrain (real KG), Hyper, Origami, Granola, /knowledge | "Mem0" is actually a gbrain CLI shim. Qdrant is decommissioned but vestigial — `/api/health` still probes it. gbrain external Bun CLI is required but not vendored. Hyper integration is a `claude -p` subprocess. Origami pipeline skips "step 4" with no explanation. |
| **07** | [`07-BACKEND-INFRA.md`](07-BACKEND-INFRA.md) | Flow scheduler, auto-deploy, pacer, permission-watcher, audit log, spawn helpers | 20 registered flows (some out of scope — see omissions above). Two distinct audit stores (`lib/audit-log.ts` vs `server/audit.ts`) — relationship unclear. Hourly dashboard restart kills long-running flows mid-flight. |

*(Dossiers 04 and 08 — approval-bridge and MCP/misc — covered the removed
subprojects above and are intentionally absent.)*

---

## How to use this pack

1. Read this README.
2. Pick a dossier from the table above (start with the area you're assigned).
3. Inside the dossier, jump to **"Suggested order of attack"** at the bottom.
4. Work the order. For each sub-feature, run the local-run command, then
   the stress-test scenarios. Fix forward.
5. **Do not skip the "Open questions" section** — ask the operator
   before guessing.

## Deploy

Per `DEPLOYMENT.md`: two LaunchAgents (long-running dashboard + hourly
auto-deploy). You will be installing this on your own Mac. The
approval-bridge launchd plist references a removed subproject — **do not
install it**.

## Cross-references

- `ARCHITECTURE.md` — structural map. Note: bridge sections describe
  removed subprojects.
- `FEATURE_AUDIT.md` — historical feature catalog.
- `BUG_AUDIT.md`, `WIRING_TODO.md`, `KNOWN_ISSUES.md`, `MEMORY_AUDIT.md`,
  `FIX_AUDIT.md`, `MERGE_CONFLICTS.md`, `CLEANUP_TODOS.md`.
- `ENV_REFERENCE.md` — env vars + Keychain accounts.

If a dossier and one of the above disagree, **the dossier wins** (it was
grounded against current code; the audit MDs may be stale).
