# Frontend (Dashboard UI) — Handoff

Audience: contractor picking up unfinished UI work, finishing features that don't yet work, stress-testing every page.
Scope: `dashboard/` (Next.js 16 + React 19) — layout, auth surface, all top-level pages, sidebar, settings tabs, shared chrome.
Out of scope (other handoff docs cover): approval-bridge UI, MCP, nightly-audit, business logic inside each feature.

---

## TL;DR (5 bullets)

1. **Page count.** 10 top-level page directories + root `/` + 4 redirect-only paths (see `dashboard/next.config.ts:46-53`). Sidebar advertises **11 routes** (`dashboard/src/components/nav-config.ts:22-49`); they are `/`, `/leads`, `/email`, `/linkedin`, `/x`, `/voice`, `/origami`, `/knowledge`, `/history`, `/settings`, `/drafts`. The prompt's expected list (`actions, audit, schedule, sessions`) doesn't exist as pages — those are redirects to `/`, `/history`, and `/history?tab=…`.
2. **Working pages (renders, calls real APIs, generally functional, but with per-page UX bugs).** `/` (home), `/email`, `/x`, `/voice`, `/history`, `/settings`, `/drafts`, `/leads`, `/knowledge`, `/origami`.
3. **Stub / passive pages.** `/linkedin` is intentionally a **read-only stub** — `LinkedInPageClient.tsx:31-44` shows "LinkedIn surfaces are passive in this run. No LinkedIn API, browser, scrape, login, invite, DM, withdraw, or profile request is started from this page mount." All 3 tabs render the same placeholder copy.
4. **Broken at runtime even when code is present.** Anything depending on `LAMBDA_BASE_URL`/`LAMBDA_API_KEY` (VoiceSection on `/x`, email campaign drafts, Origami) silently no-ops or 500s. `gbrain` probes on `/knowledge` and `/settings` show "stats unavailable" if the CLI isn't installed. Telegram, Hunter, Postiz integrations are conditional on Keychain secrets — see `dashboard/src/lib/env.ts` and `ARCHITECTURE.md:95-110`.
5. **Build & tests.** `bun run build` is expected to pass on a clean tree; `bun run test` runs ~60+ test suites (`dashboard/package.json:8`). Playwright e2e (`bun run test:e2e`) requires `OPENCLAW_E2E_STABLE_FIXTURES=1` and a running dashboard (see `dashboard/playwright.config.ts:12-18`). Cosmetic build warnings to ignore: lucide-react `useLayoutEffect` SSR warning, react-force-graph-2d canvas2d warning (`KNOWN_ISSUES.md:25-26`).

---

## Build & dev workflow

```bash
cd dashboard
bun install                  # or npm install
bun run dev                  # binds 3000 (Next default) in dev,
                             # but production runs on 18790 — see env.PORT.
                             # Sets OPENCLAW_LOCAL_TRUSTED=true by default
                             # (see dashboard/package.json:5).
bun run build                # full Next compile + typecheck
bun run typecheck            # tsc --noEmit (faster signal)
bun run test                 # bun:test suite (heavy — see package.json:8)
bun run test:vitest          # vitest suite (leads, stanford, x-browser)
bun run test:e2e             # Playwright; uses OPENCLAW_E2E_STABLE_FIXTURES=1
```

Production launch (set up via LaunchAgent `ai.openclaw.dashboard` — see `dashboard/README.md:29-65`): `npm run build && npm start -- -p 18790`.

Required env (all optional in trusted dev mode, else fail-closed):
- `OPENCLAW_TOKEN` — bearer for cookie HMAC and gateway WS auth.
- `OPENCLAW_LOCAL_TRUSTED=true` — dev shortcut, auto-mints read-only session cookies.
- `LAMBDA_BASE_URL`, `LAMBDA_API_KEY`, `LAMBDA_MODEL` — Qwen H100 endpoint.
- `HUNTER_API_KEY`, `TELEGRAM_BOT_TOKEN`, `APPROVAL_BRIDGE_TOKEN` — per-feature.
- `OPENCLAW_E2E_STABLE_FIXTURES=1` — replaces live system probes with fixtures in `app/page.tsx:27-73` and the EventsView audit list (`components/history/views/EventsView.tsx:19-21`).
- See `WIRING_TODO.md:126-152` for the full preflight env checklist.

Allowed dev origins: `127.0.0.1`, `localhost`, `::1` (`dashboard/next.config.ts:8`). Adding LAN hosts requires editing this list — Next 16 silently rejects fetches with other origins.

---

## Auth surface

### Login flow (`POST /api/auth/login`)
`dashboard/src/app/api/auth/login/route.ts:27-59`. Exchanges `Authorization: Bearer <OPENCLAW_TOKEN>` for a `Set-Cookie: openclaw_session=v2.rw.<exp>.<nonce>.<hmac>; HttpOnly; SameSite=Strict; Path=/; Max-Age=86400`. There is **no HTML login form** — the UI is expected to POST this once with a bearer from environment / Keychain. The browser then carries the cookie automatically.

### Cookie semantics
`dashboard/src/lib/dashboard-session.ts:23-189`:
- Cookie name: `openclaw_session`. HttpOnly + SameSite=Strict + (`Secure` only over HTTPS, gated on `OPENCLAW_TRUST_FORWARDED_PROTO`).
- Format v2: `v2.<scope>.<expMs>.<nonceHex>.<hmac>`. Scope is `r` (GET/HEAD only) or `rw` (any method).
- Legacy v1 cookies (`v1.<exp>.<nonce>.<hmac>`) are downgraded to `r` per Codex review #5 (`dashboard-session.ts:111-134`).
- HMAC key: `OPENCLAW_TOKEN` if set + ≥16 chars; otherwise a per-process random nonce (so cookies don't survive restarts in dev — `dashboard-session.ts:43-58`).
- Inbound gate: `dashboard/src/lib/route-auth.ts:1-150` (for all routes that opt in) and `dashboard/src/lib/request-auth.ts:1-100` (slightly weaker — see BUG-004 below).

### Dev mode bypass (`OPENCLAW_LOCAL_TRUSTED`)
`dashboard/src/proxy.ts:26-54`. In dev mode the Next.js middleware (file is `proxy.ts` but acts as Next 16 proxy — note `dashboard/AGENTS.md` warns this is not the Next.js you know) auto-mints a **scope=r** cookie on every page navigation. Cannot POST/mutate. To get a mutating cookie, the operator must still set `OPENCLAW_TOKEN` and POST `/api/auth/login` — there is no safe shortcut (see `route.ts:18-26`).

### What's broken in auth
- **BUG-004** (`BUG_AUDIT.md:74-81`) — `request-auth.ts:18-26` accepts a valid cookie without validating `Origin`/`Referer`. Any same-host localhost page can CSRF mutating routes (e.g. app-janitor). Not fixed at time of this handoff.
- **BUG-049** (`BUG_AUDIT.md:482-489`) — same module accepts forgeable `Sec-Fetch-Site` evidence as auth.
- **BUG-050** (`BUG_AUDIT.md:491-498`) — health audit guard rejects IPv6 loopback dashboards, so `/api/health` from `[::1]:18790` skips audit rows.
- The `OPENCLAW_LOCAL_TRUSTED=true` default in `dashboard/package.json:5` means "everything works in dev" but disguises auth bugs that bite the moment you set `OPENCLAW_LOCAL_TRUSTED=false` for LAN deploy.
- No persistent session secret in dev — every dashboard restart logs you out (`dashboard-session.ts:54-57`).

---

## Sidebar / nav inventory

Top-level routes from `dashboard/src/components/nav-config.ts:22-49` (single source of truth for both desktop sidebar and mobile hamburger after BUG-063 fix in `Sidebar.tsx` + `TopBar.tsx`):

| Route | Sidebar label | Page file | Renders | Status |
|-------|---------------|-----------|---------|--------|
| `/` | Home | `app/page.tsx` (175 lines) | Operator console: clickable KPI row, system meters, CommandBar, HistoryPanel. Server component with sys-probe caching. | Works (KPIs/history live; sys stats real on macOS only) |
| `/leads` | Leads | `app/leads/page.tsx` (7 lines) → `components/leads-people/LeadsPageClient.tsx` | Companies + contacts CRM (Qwen-fed). Polls `/api/leads-people/...` every 30s. | Works |
| `/email` | Email | `app/email/page.tsx` → `components/channels/EmailPageClient.tsx` (88 lines) | 2-tab (Important Inbox / Outbound). Polls `/api/email/todo` and `/api/email/campaigns` every 60s. Tab counts in badges. | Works (BUG-066, BUG-070, BUG-071 unfixed) |
| `/email/campaigns/[slug]` | (subpage) | `app/email/campaigns/[slug]/page.tsx` | Campaign review with ranked responders. Loads via `getCampaign(slug)`. 404 if unknown. | Works (BUG-069 — "View thread" is a no-op `console.info`) |
| `/linkedin` | LinkedIn | `app/linkedin/page.tsx` → `components/channels/LinkedInPageClient.tsx` (46 lines) | **STUB.** Three tabs (Campaign / Outgoing / DMs) all render the same passive placeholder text. | **Stub** (intentional in this snapshot) |
| `/x` | X | `app/x/page.tsx` → `components/channels/XPageClient.tsx` (80 lines) | 3-tab (Knowledge Base / Posting Queue / Replies). Polls `/api/x-likes/{kb,drafts}` and `/api/x/replies` every 8s. VoiceSection (X-likes pipeline) lives inside this page, not `/voice`. | Works (BUG-014, BUG-015, BUG-067, BUG-094 — see per-page) |
| `/voice` | Voice | `app/voice/page.tsx` (17 lines) → `components/voice/VoiceClient.tsx` | Server-loads `readVoiceState()`. Renders huddle list + VoicePlayer + RoutingRules. Note: NOT the X-likes voice pipeline (that's on `/x`). | Works (passive — no live transcribe) |
| `/origami` | Origami | `app/origami/page.tsx` → `app/origami/OrigamiPageClient.tsx` | Lead-gen runs. Starts a streaming `/api/origami/run` request via `useOrigamiStream`. Renders cost meter + shard strip + results table. | Works when Lambda+Perplexity creds set; otherwise stream errors |
| `/knowledge` | Knowledge | `app/knowledge/page.tsx` (34 lines) → `components/knowledge/KnowledgeClient.tsx` | Server-loads `loadKnowledgeStats()` (gbrain CLI). Renders categories, search box, KnowledgeGraphCanvas (currently always **empty** — `page.tsx:25-32`: "loaders aren't implemented yet"). | Partial — search + sweepStale POSTs work, graph and facts always empty |
| `/history` | History | `app/history/page.tsx` (47 lines) | 3-tab shell (`events`, `transcripts`, `schedule`) chosen via `?tab=`. EventsView is server-rendered from SQLite audit log. | Works |
| `/settings` | Settings | `app/settings/page.tsx` (363 lines) → `components/settings/SettingsClient.tsx` | 11 tabs via `?tab=`. Server-loads openclaw.json + health + gbrain + launchctl + auto-deploy + voice + automations. | Works (BUG-072 — agents Run buttons can overlap) |
| `/drafts` | Drafts | `app/drafts/page.tsx` (7 lines) → `components/drafts/DraftsClient.tsx` | Cross-channel email draft review surface. Polls `/api/email/drafts` every 8s. Buttons POST to `/api/leads/act` and `/api/flows/email_lead_sweep`. | Works |

**Sidebar-extras (not pages, but in layout):**
- Gateway status card (`Sidebar.tsx:113-139`) — polls `/api/health` every 8s.
- TopBar with build-SHA pill linking to `/settings?tab=advanced#auto-deploy` (`TopBar.tsx:119-125`).
- `Ticker` event ticker in layout (`app/layout.tsx:56-57` — fed by `/api/events/stream` SSE).
- `CommandPalette` (`app/layout.tsx:61`) — ⌘K, **BUG-015**: "Leads" command navigates to Email (`BUG_AUDIT.md:171-180`).

**Redirect-only paths (`dashboard/next.config.ts:46-53`):** `/actions` → `/`, `/audit` → `/history`, `/sessions` → `/history?tab=transcripts`, `/schedule` → `/history?tab=schedule`. Anyone linking to `/sessions` etc. (e.g. **BUG-064**, `home/RecentSessionsPanel.tsx:63-79`) hits the redirect rather than 404, but the home panel still uses a stale label.

---

## Per-page deep-dive

### `/` — Operator Console (Home)

- **Purpose.** Dense single-screen dashboard: KPIs, history feed, command bar, system meters.
- **Files.** `dashboard/src/app/page.tsx` (175 lines, server component); components in `dashboard/src/components/home/{KpiRowClickable,SysRow,CommandBar,HistoryPanel,RecentSessionsPanel}.tsx`; helper libs `lib/dashboard/{live-data,kpi-builders,code-shipped,cost-stats,email-stats,linkedin-stats,history-feed}.ts`.
- **APIs called.** Server-side only (it's an RSC). System probes: `/usr/bin/vm_stat` and `statfsSync(homedir)` (`page.tsx:96-136`). Sidebar polls `/api/health` (independent).
- **What renders right now.** Working: real KPIs from local files; history list; sys-meters refreshed every 5s (caching, `page.tsx:24-26`). On non-macOS, memory-pressure falls back to `os.freemem()` (`page.tsx:93-94`).
- **What's broken / stubbed.** RecentSessionsPanel "view all" points at `/sessions` which is now a redirect (BUG-064). CommandBar (`components/home/CommandBar.tsx`) is the "Ask Claw" entry — verify what it actually does when submitted; it may just push to chat. `OPENCLAW_E2E_STABLE_FIXTURES=1` replaces history with hard-coded May-5 data (`page.tsx:28-73`).
- **Stress tests.** (a) Load with no network — KPIs should still render (file-only). (b) Spawn 10 tabs to `/` — sys-stats cache (`page.tsx:24-26`) should prevent process pile-up. (c) Click each KPI card — verify each lands on the correct page.
- **Open questions.** Are KPI dollar amounts pulling from `costStats()` (which reads `~/.openclaw/dashboard/audit.sqlite`) accurate when sqlite has fewer rows than expected? Does Ticker SSE leak on rapid nav?

### `/leads` — CRM

- **Purpose.** Per-person CRM grouped by company; Qwen auto-updates contacts; profile change feed.
- **Files.** `app/leads/page.tsx` (7-line passthrough); `components/leads-people/{LeadsPageClient,CompanyList,CompanyDetail,PersonCard,RecentChanges}.tsx`.
- **APIs called.** `/api/leads-people/companies`, `/api/leads-people/companies/[id]`, `/api/leads-people/people/[id]`, `/api/leads-people/changes` — polled every 30s via `useAbortablePoll` (`LeadsPageClient.tsx:17,48-52`).
- **What renders.** Companies list (left), selected-company detail with PersonCards (right). Profile changes pill (live).
- **What's broken / stubbed.** Pre-existing tests reference `/leads` as deleted (`FIX_AUDIT.md:438`) — there is leftover noise but the page itself works. BUG-074 (sqlite generated-column rebuild on every DB open) silently stalls startup but is a backend issue.
- **Stress.** (a) >1000 companies — list virtualization? (b) Switch companies rapidly — abort/in-flight handling. (c) Trigger a 5xx from `/api/leads-people/*` and confirm UI doesn't blank out.
- **Open questions.** Where do new companies enter the DB — UI button or backend sweep only?

### `/email` — Inbox + Outbound (2-tab)

- **Purpose.** Triage important inbox (ranked todos + draft maker) and outbound campaigns.
- **Files.** `components/channels/EmailPageClient.tsx`; tabs in `components/channels/email/{ImportantInboxTab,OutboundTab,EmailTabsNav,DraftMakerCard,ToDoTodayCard,CampaignsList,review/*}.tsx`; underlying email model in `components/email/{EmailClient,EmailList,EmailRow,EmailMessage,EmailThread,ComposeStrip}.tsx`.
- **APIs.** `/api/email/todo`, `/api/email/campaigns`, `/api/email/draft-maker`, `/api/email/draft-maker/send`, `/api/email/drafts`, `/api/email/calendar-slots`, `/api/email/campaigns/[slug]/review/...`.
- **What renders.** Top: tab nav with live counts (60s poll). Inbox tab = ToDoTodayCard + DraftMakerCard + EmailThread. Outbound tab = CampaignsList.
- **What's broken / stubbed.**
  - **BUG-065** — `OutboundTab.tsx:3-16,34-35` calls `useRouter` despite a comment saying it shouldn't (renders fine in app, throws in unit tests).
  - **BUG-066** — `ImportantInboxTab` draft generation can set state after unmount (no AbortController on `/api/email/draft-maker`).
  - **BUG-068** — `CampaignsList` 30-day stats don't tick after midnight.
  - **BUG-069** — Campaign review "View thread" is a `console.info` only.
  - **BUG-070** — Forward modal lacks `role="dialog"`, focus trap, Escape.
  - **BUG-071** — `ComposeStrip.tsx:153-159` "Save draft" and "Schedule send" render enabled but have no handlers.
  - **BUG-019** — CSV header parsing on campaign import requires lowercase.
- **Stress.** (a) Send same email twice quickly via Cmd+Enter — BUG-018 (double-send) is fixed but worth re-checking. (b) Open the Forward modal and Tab — focus escapes. (c) 200+ inbox items.
- **Open questions.** Is `/api/email/todo` actually doing AI ranking or just rule-based right now?

### `/email/campaigns/[slug]` — Campaign review

- **Files.** `app/email/campaigns/[slug]/page.tsx`; client in `components/channels/email/review/CampaignReviewClient.tsx`.
- **APIs.** Server-loads `getCampaign(slug)` + `getCampaignReview(slug)`. 404 via `notFound()` (`page.tsx:14-15`).
- **What's broken.** Qwen errors are swallowed (`page.tsx:19-24`) — review may render with `executiveSummary: null` and no indication to the user. "View thread" is a no-op (BUG-069). Per-campaign action accepts any `sendMode.at` string (BUG-011 backend).
- **Stress.** (a) Open campaign whose review hasn't been computed — should not throw. (b) Click "View thread" — confirm dead.

### `/linkedin` — STUB

- **Purpose.** (Eventual) campaign + outgoing + DMs.
- **Files.** `app/linkedin/page.tsx` (7 lines) → `components/channels/LinkedInPageClient.tsx` (46 lines).
- **APIs.** **None.** Sets `outgoingCount={0}` and `dmsUnread={0}` as literal props (`LinkedInPageClient.tsx:16-17`).
- **What renders.** Tab nav with zero counts + a placeholder panel with explicit text: "LinkedIn surfaces are passive in this run. No LinkedIn API, browser, scrape, login, invite, DM, withdraw, or profile request is started from this page mount." (`LinkedInPageClient.tsx:36-40`).
- **What's broken / stubbed.** The whole page. There ARE real LinkedIn components living in `components/channels/linkedin/{StartCampaignTab,CurrentOutgoingTab,DMsTab,AutoWithdrawDrawer,LinkedInTabsNav,...}.tsx` (with their own bugs — BUG-014/BUG-060/BUG-061/BUG-062/BUG-080). They are imported but not rendered by `LinkedInPageClient.tsx`. The stub appears to be deliberate during the runbook window (avoid LinkedIn live login — see `FEATURE_AUDIT.md:215-221`).
- **Stress.** Re-wire `PassiveLinkedInPanel` to delegate to `StartCampaignTab`/`CurrentOutgoingTab`/`DMsTab` and confirm each can render in isolation. Tests in `dashboard/src/components/channels/linkedin/__tests__/` cover individual tabs.
- **Open questions.** Is this a hard stub for the merge window or a partial revert? Compare to git history — likely the consolidation rollback referenced in `FEATURE_AUDIT.md:33-46`.

### `/x` — X channel (KB / Queue / Replies) + VoiceSection

- **Files.** `components/channels/XPageClient.tsx` (80 lines); tabs `x/{KnowledgeBaseTab,PostingQueueTab,RepliesTab,XTabsNav,ReplyCard,Tweet,TweetStats,ThreadBuilder,EngageQueue,ScheduleQueue}.tsx`; the X-likes "voice" pipeline UI is `components/channels/VoiceSection.tsx` (not `/voice`).
- **APIs.** `/api/x-likes/kb`, `/api/x-likes/drafts`, `/api/x-likes/run`, `/api/x-likes/settings`, `/api/x/replies`, `/api/x/mentions`, `/api/channels/x/status` — counts polled every 8s.
- **What renders.** Tab nav with live counts; each tab fetches its own data. KnowledgeBaseTab loads included/excluded X likes; PostingQueueTab shows pending drafts with approve/reject; RepliesTab shows pending @-replies.
- **What's broken / stubbed.**
  - **BUG-014** — `PostingQueueTab.tsx:145-153` Save-as-draft and Schedule buttons literally have `title="not yet wired"` and are disabled.
  - **BUG-015** — counts could zero on transient failure (fixed via `useAbortablePoll`, `XPageClient.tsx:23-65`).
  - **BUG-067** — RepliesTab poller can set state after unmount.
  - **BUG-094** — reply char counter uses `.length` while validator uses codepoint count.
  - **BUG-013** — `/api/channels/x/status` undercounts backlog (capped page reads).
  - VoiceSection on `/x` will not generate any drafts without `LAMBDA_BASE_URL`/`LAMBDA_API_KEY` — `WIRING_TODO.md:11-33`.
- **Stress.** (a) Pending drafts >100. (b) Trigger generate with no API key — error path. (c) Switch tabs rapidly.

### `/voice` — Huddles + RoutingRules

- **Files.** `app/voice/page.tsx` (17 lines); `components/voice/{VoiceClient,HuddleList,HuddleCard,VoicePlayer,Waveform,RoutingRules}.tsx`; data `lib/voice/state.ts`.
- **APIs.** Server-side `readVoiceState()` only. No client polling. `VoicePlayer` is local-only playback.
- **What renders.** Huddle list (left), VoicePlayer (top right), RoutingRules (bottom right). Falls back to `fallbackPlayback()` if no transcript meta (`VoiceClient.tsx:29-38`).
- **What's broken / stubbed.** `Waveform.tsx` may be a fake — verify. **BUG-095**: `readVoiceState()` reads only 500 audit events, so `todayCount` undercounts. No way to add/edit a routing rule in this UI snapshot — verify.
- **Stress.** (a) >50 huddles. (b) Huddle with no playback meta (synthesized fallback). (c) Switch selection rapidly.

### `/origami` — Lead-gen streaming

- **Files.** `app/origami/page.tsx` (7 lines); `app/origami/OrigamiPageClient.tsx`; subcomponents in `app/origami/components/{ResultsTable,CostMeter,ShardStrip}.tsx`; hook `app/origami/hooks/useOrigamiStream.ts`.
- **APIs.** Streaming `POST /api/origami/run` (presumed SSE); plus run list query.
- **What renders.** A textarea + start button + cost meter + shard strip + a results table updating as evidence streams in.
- **What's broken / stubbed.** **BUG-076** (`origami/perplexity.ts:102-151`) — abort timer cleared after headers, so a stalled body hangs the run forever. **BUG-078** — partial provider failures lose cost telemetry. Requires `LAMBDA_API_KEY` + `PERPLEXITY_API_KEY` to function.
- **Stress.** (a) Start a run with bad creds. (b) Cancel mid-stream. (c) `shardCount=10, targetCount=200` — load test the table.

### `/knowledge` — gbrain / Mem0 search + graph (mostly empty)

- **Files.** `app/knowledge/page.tsx` (34 lines); `components/knowledge/{KnowledgeClient,Categories,CategoryItem,FactList,Fact,KnowledgeGraphCanvas}.tsx`.
- **APIs called.** Server-side `loadKnowledgeStats()` (gbrain CLI spawn). Client: `POST /api/kg/sweep-stale` (button), `POST /api/kg/fact` (add fact via dialog).
- **What renders.** Categories sidebar with `pages`/`chunks`/`embedded` counts; search input; KnowledgeGraphCanvas (uses `react-force-graph-2d`); fact list.
- **What's broken / stubbed.** Page **deliberately ships empty graph + empty facts** — `page.tsx:25-32` says "graph data is intentionally empty here; the loaders aren't implemented yet." The KnowledgeGraphCanvas will render nothing. Search filters whatever's in `factsByCategory.all` which is also empty. If gbrain CLI isn't installed, header says "stats unavailable (gbrain probe failed — see /settings)" (`page.tsx:18-19`).
- **Stress.** (a) Click sweep-stale with no gbrain — verify error toast. (b) Add a fact via dialog and confirm `/api/kg/fact` POST.
- **Open questions.** Implementing real graph loaders is a known TODO. Where do facts come from once wired — gbrain `list` CLI?

### `/history` — 3-tab (events/transcripts/schedule)

- **Files.** `app/history/page.tsx` (47 lines); `components/history/{HistoryShell,HistoryTabs}.tsx`; views in `components/history/views/{EventsView,TranscriptsView,ScheduleView}.tsx`.
- **APIs.** All server-side per-view. EventsView reads `lib/server/audit.ts:listEvents/countToday` (SQLite). TranscriptsView reads agent session jsonl. ScheduleView reads `lib/flows/automations-config.ts`.
- **What renders.** Tab nav + chosen view. `?id=<sessionId>` deep-links into TranscriptsView (input validated by SESSION_ID_RE — `page.tsx:25`).
- **What's broken / stubbed.** None obvious; works on real data when the dashboard has been running. Audit filter dropdown (`AuditFilters`) is purely client-side filtering — large dataset performance unknown.
- **Stress.** (a) `?tab=transcripts&id=<weird>` — should fall through. (b) Audit list with >10k rows. (c) Schedule tab with no automations enabled.

### `/settings` — 11 tabs

- **Files.** `app/settings/page.tsx` (363 lines); shell `components/settings/{SettingsClient,SettingsNav,SettingGroup,SettingRow,Toggle,ThemeSwitcher,AutoDeployPanel}.tsx`; reconciliation tab `components/settings/reconciliation/{ReconciliationPanel,BehaviorCard,ConnectedSourcesCard,DaemonStatusCard,RecentAutocorrectsCard}.tsx`.
- **Tab list** (from `SettingsNav.tsx:5-17`): appearance · account · channels · agents · memory · reconciliation · api · notifications · keyboard · privacy · advanced.
- **APIs.** Heavy server-side load in `buildServerData()` (`page.tsx:207-345`) — `openclaw.json`, `/api/health`, gbrain stats+doctor, launchctl list, email audits, X state, LinkedIn state, voice state, automations, auto-deploy status. Client POSTs: `/api/flows/[name]`, `/api/kg/sweep-stale`, `/api/huddle/click-mode`, `/api/auto-deploy/{run,pause,resume}`, `/api/reconciliation/*`.
- **What renders.** Settings landing on `appearance` if no `?tab=`. Each tab renders different `SettingGroup`s. AutoDeployPanel under `advanced` tab.
- **What's broken / stubbed.**
  - **BUG-072** (`SettingsClient.tsx:149-166`) — clicking "Run now" on two different agents quickly fires two POSTs. Fix attempt at `SettingsClient.tsx:156-158` only refuses concurrent if `busy !== null`; race window still present.
  - **WIRING_TODO §3** (line 59) is now **stale**: it claims AutoDeployPanel is missing on `origin/main`, but it exists at `components/settings/AutoDeployPanel.tsx`. Confirm by running settings tab and checking the panel renders.
  - **BUG-046** previously caused gbrain stats to always be 0 (now fixed per `FIX_AUDIT.md:166-172`).
  - **BUG-072** also surfaces here with double-run risk.
  - "Match system theme" toggle is local-only state (`SettingsClient.tsx:117`), no actual persistence beyond localStorage.
  - `goChannel()` (`SettingsClient.tsx:139-149`) has hardcoded route map — clicking unrecognized channel names just sets a notice with "no dashboard setup page yet".
  - `huddleClick` mode setting POSTs to `/api/huddle/click-mode`; failures should rollback UI state — verify.
- **Stress.** (a) Open `/settings?tab=advanced` with launchctl unavailable — should not throw. (b) Open `/settings` while gbrain is broken — verify probe-error pill renders (`AutoDeployPanel.tsx:30-35`). (c) Tab-switch rapidly; URL should stay in sync.

### `/drafts` — Cross-channel draft review

- **Files.** `app/drafts/page.tsx` (7 lines); `components/drafts/DraftsClient.tsx`.
- **APIs.** `GET /api/email/drafts` (polled every 8s), `POST /api/flows/email_lead_sweep`, `POST /api/email/drafts` (refresh), `POST /api/leads/act` (approve/discard).
- **What renders.** Three lists: drafted (ready to send), awaitingPush (Qwen ready, no Outlook draft yet), skipped (classifier filtered). Per-account stats. Inline edit Textarea on each draft.
- **What's broken / stubbed.** Toast-only feedback (`DraftsClient.tsx:90-99`). No undo. The drafts pipeline depends on `email_lead_sweep` flow + Outlook OAuth (`FEATURE_AUDIT.md:198-208`). Without Outlook the page renders `awaitingPush: []` and operators see "no drafts" without context.
- **Stress.** (a) Concurrent edits to same draft across two tabs. (b) Server returns malformed JSON. (c) Approve while a generate is in-flight.

---

## Cross-cutting concerns

### Layout chrome
- `app/layout.tsx:35-66` mounts Sidebar (desktop) + TopBar (mobile-friendly) + Ticker + CommandPalette inside ThemeProvider.
- **No-FOUC inline script** (`layout.tsx:32`) seeds `data-theme`/`data-density`/`data-motion` attrs before React mounts. Each `getItem` is wrapped in its own try/catch so a Safari private-mode failure doesn't blank everything (BUG E2-9 historical note).
- Fonts: `Inter_Tight` + `JetBrains_Mono` from `next/font/google`.

### Theme / density / motion primitives
- `lib/theme.tsx` — two themes `b` (brutalist, default) and `c` (accent). Provider + localStorage + cross-tab sync.
- `lib/density.tsx` — `comfortable` | `compact`. Provider-less hook.
- `lib/motion.tsx` — `system` | `reduced`. Honors OS `prefers-reduced-motion`; user can opt-in even when OS doesn't.
- All three use the same no-FOUC pattern and storage-event cross-tab sync.
- Reset button in Settings → Appearance (`SettingsClient.tsx:129-137`) clears all three localStorage keys + reloads.

### Loading / error states
- Most polling lives behind `hooks/useAbortablePoll.ts`. **BUG-058** (`BUG_AUDIT.md:568-575`) — the hook doesn't apply real backoff on 5xx, just retries at `intervalMs`. Stress: stop an API, leave dashboard open — verify it doesn't pin CPU.
- Many pages keep last-known values on transient API failures (good); some zero them on the first failure (bad — see BUG-061).
- No global error boundary that I could find — a thrown render in any subtree may show Next.js default error UI rather than something branded. Worth verifying with a deliberately-thrown component.

### Hydration
- Several `data-motion`/`data-density` attrs are set by inline script before React mounts; the hooks then re-read from the DOM in an effect to avoid SSR mismatch (`density.tsx:26-33`, `motion.tsx:30-38`).
- TopBar clock returns `null` on SSR to avoid a `--:--:--` flash (`TopBar.tsx:54-64`).
- `<html suppressHydrationWarning>` is used (`layout.tsx:44`) — ensure nothing legitimate hides behind this.

### Mobile
- Sidebar is `hidden lg:flex` — below the `lg` breakpoint operators get the TopBar `☰ menu` `<details>` element with the same NAV list. BUG-063 (mobile menu missing `/origami` and `/drafts`) was fixed by the shared `nav-config.ts`.
- No tablet-specific styling I could find.

### Telemetry / observability
- `/api/health` poll every 8s (Sidebar status card).
- No client-side error reporter that I could find (no Sentry, no console hook).
- Build SHA pill in TopBar requires `NEXT_PUBLIC_BUILD_SHA` (`TopBar.tsx:29-32`); falls back to `"local"`.

### Build warnings to ignore
- lucide-react `useLayoutEffect does nothing on the server` — non-fatal SSR warning, library hasn't fully migrated to React 19 (`KNOWN_ISSUES.md:25`).
- react-force-graph-2d `canvas2d is unsupported` — happens on SSR or empty graph; fine because `/knowledge` graph is empty anyway (`KNOWN_ISSUES.md:26`).
- Next 16 `compiled successfully` may log twice on first request (`KNOWN_ISSUES.md:24`).

### Test surface (what already passes)
- `bun run test` covers ~60+ component + lib + route tests. All green per `FEATURE_AUDIT.md:272`.
- Playwright e2e (`dashboard/src/tests/e2e/`): `a11y`, `email-campaign-review`, `email-campaigns`, `email-draft-maker`, `email-tabs`, `linkedin-tabs`, `reconciliation-api`, `settings-reconciliation`, `theme-toggle`, `visual`, `x-tabs`. Requires `OPENCLAW_E2E_STABLE_FIXTURES=1` for stability.
- Snapshot diff cap is `5000 px` (~0.02%) to absorb sidebar latency jitter (`playwright.config.ts:8-11`).

---

## Suggested order of attack

1. **Wire up `/linkedin` (biggest stub).** `LinkedInPageClient.tsx:24-44` already imports `LinkedInTabsNav` and the real tab components exist under `components/channels/linkedin/`. Replace `PassiveLinkedInPanel` with the real tabs and verify each renders. Then re-test all LinkedIn-related BUG_AUDIT entries (#060/#061/#062/#080).
2. **Fix the unwired buttons.** Quick wins, ALL well-documented:
   - BUG-014 — PostingQueueTab "Save as draft"/"Schedule post" (`components/channels/x/PostingQueueTab.tsx:145-153`).
   - BUG-069 — RankedResponderRow "View thread" (`components/channels/email/review/RankedResponderRow.tsx:143-153`).
   - BUG-071 — ComposeStrip "Save draft"/"Schedule send" (`components/email/ComposeStrip.tsx:153-159`).
   - BUG-064 — RecentSessionsPanel "view all" target.
3. **Address auth gaps before any LAN deploy.** BUG-004 (request-auth CSRF), BUG-049 (Sec-Fetch-Site forgery), BUG-050 (IPv6 health audit).
4. **Implement `/knowledge` graph loaders.** Currently empty by design (`app/knowledge/page.tsx:25-32`). Either populate from gbrain CLI or hide the graph until ready.
5. **Stabilize polling lifecycle.** BUG-066, BUG-067, BUG-058 (no backoff). Migrate the remaining hand-rolled polls onto `useAbortablePoll`.
6. **Modal accessibility.** BUG-070 — forward modal lacks ARIA + Escape + focus trap. Reuse `components/ui/PageModal` or `ActionRunModal`.
7. **Settings concurrency.** BUG-072 — block all "Run now" buttons while any flow is pending, or per-agent busy state.
8. **Stress-test under no-creds.** Confirm every page renders a clean degraded state when `LAMBDA_*`, `HUNTER_API_KEY`, `OPENCLAW_TOKEN` are all unset. Today some pages silently no-op without surfacing the cause.
9. **Hydration / SSR sweep.** Verify no `data-motion`/`data-density`/`data-theme` mismatch warnings in browser console under `npm run dev`.
10. **Mobile / tablet pass.** TopBar menu works but rendered pages may not be touch-sized. Settings nav in particular is a left-sidebar pattern.

---

## Unknowns explicitly flagged

- The on-disk state of `~/.openclaw/dashboard/automations.json` at first boot governs which agents the Settings → Agents tab shows. Default is empty → table renders "no agents" — verify this is the intended out-of-box state.
- `ChatPanel.tsx` is a component but I did not find a page that mounts it as the primary surface. Possibly invoked from `/` via CommandBar or via a chat overlay — confirm.
- The `Ticker` (`components/shell/Ticker`) connects to `/api/events/stream` (SSE) — if the gateway is disconnected, the ticker should idle silently; verify it doesn't burn reconnect attempts.
- `OPENCLAW_E2E_STABLE_FIXTURES=1` returns hard-coded dates (May 5, 2026 in `app/page.tsx:36-49`). If you see a frozen-in-time UI under e2e, that's intentional.
- The `/linkedin` stub may indicate a partial revert from PR #38 (`FEATURE_AUDIT.md:23-46` — drift note). Confirm the design intent with the operator before deciding whether to restore.
