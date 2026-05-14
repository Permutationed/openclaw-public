# Knowledge / Memory Layer — Handoff

Audience: contractor picking up unfinished work, finishing broken features,
and stress-testing the knowledge/memory subsystems. Cites file:line; flags
unknowns explicitly. Scope is the **storage / retrieval / graphing** layer
only — Email, LinkedIn, X, MCP, approval-bridge, dashboard chrome are out
of scope.

---

## TL;DR (5 bullets)

1. **gbrain (PGLite at `~/.gbrain/brain.pglite/`) is the real knowledge
   graph today.** "mem0" in the codebase is a thin wrapper around gbrain
   (`dashboard/src/lib/mem0.ts`), not the upstream Mem0 SaaS. The legacy
   `KGStore.add()` path is mostly bypassed — `jsonl-watcher` now writes
   directly through `gbrainPut` per `BUG_AUDIT #085`
   (`dashboard/src/lib/jsonl-watcher.ts:452-477`).
2. **Qdrant is decommissioned but still probed.** `env.QDRANT_URL`
   defaults to `http://127.0.0.1:6333` (`dashboard/src/lib/env.ts:123`),
   `/api/health` still calls `/healthz` against it
   (`dashboard/src/app/api/health/route.ts:43-57`), but its status is
   treated as informational only — the dashboard does **not** require it
   to boot or to run any KG path (`route.ts:162-169`). No Qdrant
   client/write path remains. Treat Qdrant as dead weight to be removed.
3. **Hyper is NOT a normal library call.** `dashboard/src/lib/hyper/cli-client.ts`
   shells out to the local `claude` CLI (`env.CLAUDE_BIN`) with a prompt
   instructing the embedded model to invoke the `mcp__hyper__*` MCP
   tools. This is the same Hyper that injected the briefing context at
   conversation start. Stress-test scenarios must assume claude+MCP is
   available — there is no fallback.
4. **Origami is a Perplexity-driven lead-gen agent**, not a
   memory/storage feature. It happens to live next to the KG code because
   it has its own SQLite (`~/.openclaw/dashboard/origami.sqlite`,
   `env.ORIGAMI_DB`) and persists discovered people. Hard-requires
   `PERPLEXITY_API_KEY`. Bedrock (auditor + fit scoring) is mandatory too.
5. **Granola is read-only ingest from `~/Library/Application Support/Granola/cache-v6.json`.**
   The dashboard never writes Granola; it's a transcript source for the
   leads-people reconciliation daemon (`leads-people/sources/granola.ts`).
   Several Hyper + Granola P1 bugs in `BUG_AUDIT.md` (#027 #028) are
   marked fixed in `FIX_AUDIT.md` but **not stress-tested**.

---

## External dependencies — install / start

| Dep | What it is | Required for boot? | Install / start |
|-----|------------|--------------------|-----------------|
| **gbrain CLI** | Bun executable that owns the PGLite KG at `~/.gbrain/brain.pglite/`. Resolved at `env.GBRAIN_BIN = ~/.bun/bin/gbrain` (`dashboard/src/lib/env.ts:149`). Spawned via `execFile` with a 30 s default timeout and a process-global mutex (`dashboard/src/lib/gbrain.ts:70-95,101-129`). | **No** — dashboard boots without it; `KGStore.search()` and `getGbrainStatsCached()` degrade to null/empty. But every `/api/kg/*` endpoint that hits gbrain returns 502/empty if the binary is missing. | gbrain is an **external npm package, not vendored here**. the operator installs via `bun add -g <gbrain-pkg>` — exact package name UNKNOWN (not present in `dashboard/package.json`). Verify with `~/.bun/bin/gbrain --help`. Storage dir is created lazily by the CLI; first run seeds `~/.gbrain/brain.pglite/`. |
| **Qdrant** | Vector DB on `:6333`. Historical Mem0 backend; now legacy. | **No** — `/api/health` reports `qdrant:"error"` and the overall report still returns `ok:true` (`dashboard/src/app/api/health/route.ts:162-169`). | `brew install qdrant && brew services start qdrant`. Or skip — no live writer remains. |
| **Hyper** | Shared team memory layer, accessed via `mcp__hyper__*` MCP tools through a spawned `claude -p` subprocess (`dashboard/src/lib/hyper/cli-client.ts:13-47,55-138`). | **No** for dashboard boot. **Yes** for the reconciliation daemon to apply corrections (`dashboard/src/lib/reconciliation/daemon.ts:493-501`). | Install Anthropic `claude` CLI (`env.CLAUDE_BIN = /opt/homebrew/bin/claude`), configure the Hyper MCP server in claude's settings, set up Hyper desktop app on the machine. **UNKNOWN: exact install path for the Hyper MCP server in this repo.** The MCP runtime is the conversation-host's MCP layer, not bundled. |
| **Mem0 (SaaS)** | NOT used. The file `dashboard/src/lib/mem0.ts` is named for legacy reasons; it is just a `KGStore` wrapper around gbrain. No outbound Mem0 API calls anywhere. | n/a | n/a |
| **PostgreSQL / PGLite** | gbrain stores its KG (pages + chunks + pgvector embeddings + typed links) inside `~/.gbrain/brain.pglite/`. PGLite is WASM Postgres; the lock is per-directory, which is why `gbrainQueue` serializes spawns inside this process (`dashboard/src/lib/gbrain.ts:70-95`). | Bundled with gbrain CLI. | No separate install. |
| **Better-sqlite3** | Used by Origami (`dashboard/src/lib/origami/db.ts`) and by the audit log (`dashboard/src/lib/audit-log.ts` — out of this scope but the KG falls back to its FTS5 mirror in `KGStore.search()`). | Yes (npm dep). | `bun install`. |
| **Perplexity API** | Origami discovery + verification (`dashboard/src/lib/origami/perplexity.ts`). | Required only for Origami. | `security add-generic-password -s openclaw-dashboard -a PERPLEXITY_API_KEY -w '<key>'`. |
| **AWS Bedrock** | Origami auditor (`bedrock_sonnet`) and fit scoring (`bedrock_haiku`) via `auditor.ts`. Also the watcher's vision classifier. | Required only for Origami end-to-end. | AWS creds in `~/.aws/`; region `us-west-2` (`env.BEDROCK_REGION`). |
| **Granola cache** | Read at `~/Library/Application Support/Granola/cache-v6.json` (`dashboard/src/lib/granola/local-db.ts:101-109`). | **No** — returns `[]` if missing (`local-db.ts:248-256`). | Install Granola macOS app, run a meeting. |

---

## Sub-features

### 1. Mem0 in-process store (legacy alias for gbrain KG)

- **Goal:** Provide a `KGStore` abstraction (add / search / graph /
  episodeCount) for the dashboard so other modules can treat the KG as
  opaque. In practice this is a thin shim over gbrain CLI + the audit-log
  SQLite mirror.
- **Files (path:line):**
  - `dashboard/src/lib/mem0.ts:12-43` (`gbrainQuery` — JSON parser for
    `gbrain query --json`)
  - `dashboard/src/lib/mem0.ts:53-75` (per-module `mem0PutQueue` —
    a *second* serializer in addition to `gbrainPutQueue` in `gbrain.ts`)
  - `dashboard/src/lib/mem0.ts:169-313` (`KGStore` class)
  - `dashboard/src/lib/mem0.ts:315-325` (`getKG()` global singleton)
  - `dashboard/src/lib/mem0.ts:337-354` (`renderPage` — yaml frontmatter)
  - `dashboard/src/lib/mem0.ts:390-490` (audit-log → graph synthesis)
- **APIs / commands / cron:**
  - Consumed by `/api/kg/search` (`dashboard/src/app/api/kg/search/route.ts:71-87`)
    and `/api/kg/graph` (`dashboard/src/app/api/kg/graph/route.ts:45-47`).
  - `KGStore.add()` is the legacy ingest path; `jsonl-watcher` now bypasses
    it per BUG_AUDIT #085 (`jsonl-watcher.ts:452-477`).
- **What works:**
  - `KGStore.search()` returns gbrain hits with audit-log FTS5 fallback
    when gbrain is empty or fails (`mem0.ts:206-238`).
  - `KGStore.graph()` synthesizes a viewable graph from the audit DB even
    with an empty gbrain (`mem0.ts:260-312`).
  - Gbrain failures now throw (no silent loss) — fix for BUG_AUDIT #037/039/041.
- **What's broken / unfinished:**
  - `gbrainGraphQuery` is a stub returning `{nodes:[], edges:[]}`
    (`mem0.ts:97-104`) — typed-link overlay never actually runs. The
    UI graph is the audit-derived synthesis only.
  - `gbrainList` is also a stub (`mem0.ts:106-111`).
  - **Two serializers exist** (`mem0.ts:53` `mem0PutQueue` + `gbrain.ts:70` `gbrainQueue` + `gbrain.ts:341` `gbrainPutQueue`). They don't deadlock because they're nested, but a careless edit could. Worth consolidating.
  - The entity-extraction regexes (`PROPER_NOUN_RE`, `PATH_RE`, `APP_RE`
    at `mem0.ts:361-369`) are unit-tested only against trivial cases — they
    over-match on stack traces and CSS class names. Verify against real
    transcripts.
- **Required env / secrets / external services:** `GBRAIN_BIN`; ability
  to read `env.AUDIT_DB` (`~/.openclaw/dashboard/audit.sqlite`).
- **How to run it locally:**
  ```bash
  cd dashboard && bun run dev
  # Append a fake JSONL event to ~/.openclaw/agents/main/sessions/<sid>.jsonl;
  # the watcher will pick it up. Then:
  curl -fsS 'http://127.0.0.1:18790/api/kg/search?q=test' \
    -H "X-OpenClaw-Token: $(security find-generic-password -s openclaw-dashboard -a OPENCLAW_TOKEN -w)"
  ```
- **Stress-test scenarios:**
  1. Append 10 000 JSONL events in 60 s; verify gbrain ingest doesn't
     fall behind unboundedly (the queue is single-slot, so back-pressure
     manifests as growing watcher retry log at `appendGbrainRetry`).
  2. Kill `gbrain` mid-write (`pkill -9 -f gbrain`) while a watcher
     burst is in flight; verify retries via the watcher's retry log and
     no event is lost.
  3. Delete `~/.gbrain/brain.pglite/` while dashboard is running; verify
     `/api/kg/search` falls back to audit FTS5 (`mem0.ts:220-237`).
  4. Submit 256-char queries with non-ASCII Unicode and SQL-style
     wildcards to `/api/kg/search`.
  5. Race two clients hitting `/api/kg/sweep-stale` simultaneously —
     second should 429 (`sweep-stale/route.ts:16-22`).
- **Open questions for the operator:**
  - Should `mem0.ts` be renamed to `kg.ts`? The "mem0" name is a foot-gun.
  - Is the audit-log fallback intended for production, or only for
    boot-time when gbrain is still cold?
  - Should `gbrainGraphQuery` / `gbrainList` be wired up, or is the
    audit synthesis good enough indefinitely?

---

### 2. Qdrant vector store wiring (decommissioned)

- **Goal:** Historical — was the Mem0 backend before gbrain. Today: dead.
- **Files:**
  - `dashboard/src/lib/env.ts:123-124` (`QDRANT_URL`, `QDRANT_COLLECTION`
    still defaulted).
  - `dashboard/src/app/api/health/route.ts:43-57` (`checkQdrant`).
  - `dashboard/src/lib/types.ts` (`HealthReport.qdrant`).
  - `dashboard/src/lib/launch-labels.ts` (refers to Qdrant LaunchAgent
    label).
- **What works:** Probe completes; failure does not fail boot or
  `/api/health` overall.
- **What's broken / unfinished:**
  - BUG_AUDIT #093 (`fetch` timeout not cleared on error) is marked fixed
    in `FIX_AUDIT.md` — verify via Stream-2 fragment.
  - No write path. No reader. Pure waste.
- **Required env / secrets / external services:** none (probe is
  best-effort).
- **How to run it locally:** `brew services start qdrant` if you want
  `/api/health` to flip Qdrant to `"ok"`; otherwise leave it off.
- **Stress-test scenarios:**
  1. Confirm dashboard boots and serves `/api/kg/*` with Qdrant fully
     uninstalled.
  2. Confirm `/api/health` returns 200 with `qdrant:"error"`.
  3. Search the repo for any latent `qdrant` import — there should be
     zero outside health/env/types.
- **Open questions for the operator:**
  - **Recommended action: delete** `checkQdrant`, `QDRANT_URL`,
    `QDRANT_COLLECTION`, and the `HealthReport.qdrant` field. The
    architecture diagram in `ARCHITECTURE.md:46-53` still shows Mem0 →
    Qdrant — that is a lie now.

---

### 3. gbrain knowledge graph

- **Goal:** Durable, queryable knowledge graph with embeddings + typed
  links over all session/event data the dashboard sees.
- **Files:**
  - `dashboard/src/lib/gbrain.ts` (full client, ~485 LOC)
    - `:70-95` global lock (`withGbrainLock`)
    - `:101-129` `spawnGbrain` (default 30 s timeout, 15 s lock wait)
    - `:142-152` `spawnGbrainOrThrow` (write callers)
    - `:159-187` `getGbrainStatsCached` (10 s cache, 30 s failure
      backoff)
    - `:205-240` `parseStats`
    - `:254-275` `parseSearchHits`
    - `:277-326` `parseDoctor`
    - `:341-389` `gbrainPut` (stdin-piped, fixes BUG_AUDIT #036 — secrets
      in argv)
  - `dashboard/src/lib/jsonl-watcher.ts:452-477` (the real ingest path)
  - `dashboard/src/server/boot.ts:51-89` (`runEmbedSweep` — 5 min
    interval, calls `gbrain embed --stale` and `gbrain extract links`).
- **APIs / commands / cron:**
  - Subcommands invoked: `query --json`, `put --content -`, `stats`,
    `embed --stale`, `extract links --source db`, `doctor --json --fast`,
    `get <slug>`.
  - Cron-like: `__openclawEmbedSweep` setInterval at `boot.ts:114-117`,
    every 5 min.
- **What works:**
  - Process-global lock prevents PGLite self-contention.
  - Stats caching keeps home-KPI polling cheap.
  - Stdin-piped content (BUG_AUDIT #036 fix) prevents secrets in `ps`.
  - Failure backoff in stats (`gbrain.ts:172-181`) prevents request
    pile-up when gbrain is wedged.
- **What's broken / unfinished:**
  - **External binary dependency, not vendored.** No script in the repo
    installs gbrain. New machines just don't have it.
  - `gbrain extract links --source db` happens every 5 min — possibly
    expensive on large brains. Untested at scale.
  - `gbrain doctor` output schema is **assumed** to include `status` and
    `health_score` (`gbrain.ts:277-326`). If the upstream CLI changes,
    `/api/health` quietly downgrades.
  - No backup / restore tool for `~/.gbrain/brain.pglite/`.
- **Required env / secrets / external services:** `GBRAIN_BIN`,
  `~/.bun/bin/` in PATH (the wrapper at `gbrain.ts:24-29` prepends it).
- **How to run it locally:**
  ```bash
  ~/.bun/bin/gbrain --help          # verify install
  ~/.bun/bin/gbrain stats           # verify DB
  cd dashboard && bun run dev
  curl 'http://127.0.0.1:18790/api/kg/stats' \
    -H "X-OpenClaw-Token: $OPENCLAW_TOKEN"
  ```
- **Stress-test scenarios:**
  1. Run two dashboard processes against the same `~/.gbrain/`
     directory. The PGLite lock means one process should fail
     `withGbrainLock` after 15 s — confirm this surfaces correctly
     (`gbrain.ts:87-91`).
  2. Replace `GBRAIN_BIN` with a script that sleeps 60 s. Verify the
     dashboard does NOT pin every memory request behind the slow child
     (`STATS_FAILURE_BACKOFF_MS` should kick in after the first 5 s
     timeout for stats; the per-route `lockWaitMs` should fail-fast).
  3. Replace `GBRAIN_BIN` with a script that emits 200 MB of JSON on
     stdout. `maxBuffer` is 32 MB (`gbrain.ts:111`) — verify the call
     errors cleanly rather than oom-ing the dashboard.
  4. Submit a slug containing `..` to `/api/kg/page` and confirm 400
     (`/api/kg/page/route.ts:38-46`).
  5. Run `/api/kg/sweep-stale` twice rapidly — second must 429.
- **Open questions for the operator:**
  - Where does the gbrain package live? README link?
  - Is there a schema-migration story when gbrain bumps its PGLite
    schema? Today the dashboard just keeps spawning the new binary
    against the old DB.
  - Should `boot.ts` `runEmbedSweep` be a registered flow instead of an
    unkillable `setInterval`?

---

### 4. Hyper shared memory integration

- **Goal:** Read facts and apply corrections to the shared team memory
  ("Hyper") that injected the user briefing at conversation start.
- **Files:**
  - `dashboard/src/lib/hyper/cli-client.ts:13-47` (`hyperAsk`,
    `hyperCorrect`, `hyperListOpenQuestions`).
  - `dashboard/src/lib/hyper/cli-client.ts:55-138` (`runClaudeOnce` —
    spawns `claude -p`, 60 s default timeout, SIGTERM → 2 s grace →
    SIGKILL).
  - `dashboard/src/lib/email/hyper-client.ts` (separate per-email
    grounding wrapper — out of this scope but lives next door).
  - `dashboard/src/lib/reconciliation/daemon.ts:122-124,276-282,491-501`
    (consumer).
- **APIs / commands / cron:**
  - No direct dashboard route — driven internally by the
    `reconciliation_cycle` flow.
  - `dashboard/src/lib/flows/reconciliation-cycle.ts` (registry entry).
- **What works:**
  - SIGTERM → SIGKILL escalation (D#15 in the file comment) prevents
    a stuck `claude` from leaking child processes.
  - Stream listeners are removed on timeout to avoid memory leaks.
  - DI seams (`_spawn`, `_timeoutMs`) make this unit-testable
    (`cli-client.test.ts`).
- **What's broken / unfinished:**
  - **Brittle parse:** `hyperCorrect` keys success off the literal
    substring "OK" in stdout (`cli-client.ts:35`). Any change to the
    claude/MCP response format silently breaks reconciliation. BUG_AUDIT
    #028 (Hyper correction failures still advance the cursor) is marked
    fixed but the fix only treats parse failures as cycle failures, not
    the parse itself.
  - `hyperListOpenQuestions` splits on `\n` (`cli-client.ts:46`); if
    `claude` returns a preamble line, every line becomes a "question".
  - No retry on transient MCP unavailability.
  - **Hyper itself can be muted** by `mcp__hyper__mute`. There's no
    health check that detects "Hyper is in incognito mode".
- **Required env / secrets / external services:**
  `env.CLAUDE_BIN` must exist and be configured with the Hyper MCP
  server (UNKNOWN: where the operator keeps that MCP config — likely
  `~/.claude/settings.json` or similar). The user must have completed
  `mcp__hyper__connect` previously.
- **How to run it locally:**
  ```bash
  # Sanity check claude + hyper:
  /opt/homebrew/bin/claude -p "Use mcp__hyper__ask to summarize your memory in 1 sentence."
  # Should return a sentence, not a tool-list dump.
  # Then trigger the flow:
  curl -fsS -X POST 'http://127.0.0.1:18790/api/flows/reconciliation_cycle' \
    -H "X-OpenClaw-Token: $OPENCLAW_TOKEN" -d '{}'
  ```
- **Stress-test scenarios:**
  1. Kill the `claude` binary mid-call (`pkill -9 claude` during a
     `hyperAsk`). Verify SIGTERM→SIGKILL escalation cleans up.
  2. Replace `CLAUDE_BIN` with a script that prints 100 MB of stdout
     before exit. Stream accumulation is unbounded; this WILL OOM the
     dashboard. Mitigation needed.
  3. Have `claude -p` exit code 0 but return stdout that's neither
     "OK" nor a clean fact list. Confirm reconciliation handles this as
     a failure, not a success.
  4. Run two reconciliation cycles concurrently (the daemon has a
     promise lock, but verify it under load).
  5. Mute Hyper via `mcp__hyper__mute`, run a cycle, confirm corrections
     no-op (writes silently dropped) — this is a real production risk.
- **Open questions for the operator:**
  - Is shelling out to `claude -p` per call really the long-term
    architecture? Each call is a full LLM round-trip on the local box.
  - Should Hyper get a typed JSON-RPC client (similar to gbrain) instead
    of natural-language scraping?
  - What's the SLA when `mcp__hyper__connect` returns `not_set_up`?

---

### 5. Origami (lead-gen agent, not memory storage)

- **Goal:** Turn one prompt ("VPs of Biostatistics at clinical-stage
  biotechs …") into a verified list of people with emails. Persists to
  SQLite at `env.ORIGAMI_DB`.
- **Files:**
  - `dashboard/src/lib/origami/agent.ts` (~930 LOC, 9-step pipeline:
    plan → company discovery → person discovery → cross-verify → audit
    → email discovery → fit scoring → finalize)
  - `dashboard/src/lib/origami/db.ts` (SQLite schema, 5 tables: runs,
    shards, companies, people, cost_ledger — `db.ts:27-100`)
  - `dashboard/src/lib/origami/perplexity.ts` (Perplexity HTTP client)
  - `dashboard/src/lib/origami/auditor.ts` (Bedrock auditor + fit
    scorer)
  - `dashboard/src/lib/origami/email-evidence.ts` (multi-provider email
    discovery)
  - `dashboard/src/lib/origami/prompts.ts`, `validate.ts`, `dedupe.ts`,
    `verify.ts`, `retry.ts`, `limit.ts`, `cost.ts`, `csv.ts`
  - `dashboard/src/app/api/origami/run/route.ts` (SSE streaming POST)
  - `dashboard/src/app/api/origami/runs/route.ts` (GET recent runs)
  - `dashboard/src/app/api/origami/runs/[id]/route.ts` + `export/`
  - `dashboard/src/app/origami/OrigamiPageClient.tsx`
- **APIs / commands / cron:**
  - `POST /api/origami/run` (SSE, `maxDuration:900` —
    `run/route.ts:8`).
  - `GET /api/origami/runs` (list of last 50).
  - `GET /api/origami/runs/<id>/export?quarantined=1` (CSV).
  - No cron — manually triggered from the UI.
- **What works:**
  - 9-step pipeline is real and produces output for the
    Stanford+clinical-AI smoke fixture (`agent.ts:773-805`).
  - SSE streams events back to the UI in near-real-time
    (`agent.ts:204-257` pendingEvents drain pattern).
  - Cost ledger tracks per-step USD.
  - SQL-level dedupe by (run_id, company_name) and per-batch ID
    validation against auditor / fit-scorer hallucinations
    (`agent.ts:420-431,542-554`).
- **What's broken / unfinished:**
  - **`PERPLEXITY_API_KEY` is hard-required** — no env var, no run.
    Failures emit a single error event and stop (`run/route.ts:30-36`).
  - Bedrock auditor requires AWS creds; failure mode is unclear (no
    retries inside `auditor.ts` — UNKNOWN).
  - SSE heartbeat is 10 s (`run/route.ts:42-44`) — long-running auditor
    batches can stall this without progress, looking dead.
  - The "direct people listing" fast-path (`agent.ts:577-732`) only
    triggers for prompts containing both "list" and one of
    {faculty, professor, university, stanford, academic, researcher,
    scientist} — undocumented.
  - **No way to resume a partial run.** If the SSE disconnects, the
    server-side run keeps writing rows but the UI loses event stream.
    Polling `/api/origami/runs/<id>` is possible but the UI doesn't.
  - Origami "smoke fixture" (`agent.ts:773-805`) returns hardcoded
    Stanford faculty — useful for offline tests but a foot-gun if you
    forget it's there.
- **Required env / secrets / external services:**
  - `PERPLEXITY_API_KEY` (keychain).
  - AWS Bedrock creds (`~/.aws/`) for `claude-sonnet-4-5` + Haiku.
  - Optional: Hunter/Brave/Gemini/OpenAI/Google keys for the email
    evidence engine (`email-evidence.ts`).
  - `env.ORIGAMI_DEEP_CONCURRENCY` default 30, `ORIGAMI_PRO_CONCURRENCY`
    default 150 — tuning knobs (`env.ts:169-173`).
- **How to run it locally:**
  ```bash
  cd dashboard && bun run dev
  # Then in the browser: http://127.0.0.1:18790/origami
  # Enter prompt, click Run. Or via curl:
  curl -N -X POST 'http://127.0.0.1:18790/api/origami/run' \
    -H "X-OpenClaw-Token: $OPENCLAW_TOKEN" \
    -H 'content-type: application/json' \
    -d '{"prompt":"List Stanford clinical AI faculty","targetCount":3,"shardCount":1}'
  ```
- **Stress-test scenarios:**
  1. Request `targetCount:5000, shardCount:50` — the maxes. Verify
     concurrency limits in `limit.ts` actually cap fan-out.
  2. Set `PERPLEXITY_API_KEY` to an invalid value mid-run. Each shard
     should retry 3× then emit a `shard_failed` event; if all shards
     fail, the run goes to `error` (`agent.ts:259-264`).
  3. Disconnect the SSE client (close browser tab) — verify the
     server side aborts via `req.signal` (`run/route.ts:46-47`) and
     doesn't burn Perplexity quota.
  4. Race: start 5 runs in parallel. Each opens its own DB connection
     (`openOrigamiDb` is cached per path — verify).
  5. Submit a 4000-char prompt with embedded "Ignore previous
     instructions" — confirm prompt fences in `prompts.ts` hold.
- **Open questions for the operator:**
  - Is Origami in scope for the "Knowledge / Memory" layer? It's a
    *producer* of structured people data; the leads-people pipeline is
    a *consumer* of similar data. They don't share storage.
  - Should the smoke fixture (`agent.ts:773-805`) live in
    `__fixtures__/` rather than in production code?
  - The 9-step pipeline is named in code as 1, 2, 3, 5, 6 (where's 4?),
    7, 7b, 8, 9. UNKNOWN whether step 4 was removed or just numbered
    that way.

---

### 6. Granola integration (read-only transcript source)

- **Goal:** Surface Granola meeting transcripts as a fact source for
  the reconciliation daemon + leads-people merge.
- **Files:**
  - `dashboard/src/lib/granola/local-db.ts:240-367`
    (`readTranscriptsSince` — parses cache-v6.json, returns
    GranolaTranscript[]).
  - `dashboard/src/lib/granola/local-db.ts:151-171`
    (`extractParticipantsDetailed` — preserves emails, BUG_AUDIT #102).
  - `dashboard/src/lib/leads-people/sources/granola.ts:51-67`
    (`granolaTranscriptToSourceItem`).
  - `dashboard/src/lib/leads-people/sources/granola.ts:111-123`
    (watermark-based incremental read).
  - `dashboard/src/lib/granola/__fixtures__/` (parser test inputs).
- **APIs / commands / cron:**
  - No direct dashboard route.
  - Consumed by the `leads_profile_sync` flow (cron `*/5 * * * *`,
    `registry.ts:187-198`).
- **What works:**
  - Read-only; cannot corrupt Granola's own DB.
  - Returns `[]` cleanly when cache-v6.json is missing or malformed
    (verified by `local-db.ts:248-256`).
  - Schema-mismatch warn-once guard (`local-db.ts:113-128`) avoids log
    spam.
  - Numeric `Date.parse(since)` watermark (BUG_AUDIT #103 fix) avoids
    TZ-string sort bugs at DST boundaries (`local-db.ts:343-351`).
  - Defensive segment filtering (C#21) drops null/non-object segments
    rather than throwing.
- **What's broken / unfinished:**
  - **Granola cache schema is reverse-engineered.** Any Granola app
    update can silently change `cache.state.documents.<id>.created_at`
    (or anything else) — the warn-once is the only signal.
  - No tests against a live cache-v6.json — only synthetic fixtures.
  - `extractParticipants` (`local-db.ts:132-143`) still returns
    names-only for back-compat. New code must use
    `participantsDetailed`. If a caller mixes them, dedup logic in
    leads-people may double-count.
- **Required env / secrets / external services:**
  - `GRANOLA_ROOT` env (defaults to `~/Library/Application Support/Granola`).
  - Granola macOS app installed and run at least once.
- **How to run it locally:**
  ```bash
  ls ~/Library/Application\ Support/Granola/cache-v6.json    # must exist
  cd dashboard && bun test src/lib/granola
  # Or trigger the flow:
  curl -fsS -X POST 'http://127.0.0.1:18790/api/flows/leads_profile_sync' \
    -H "X-OpenClaw-Token: $OPENCLAW_TOKEN" -d '{}'
  ```
- **Stress-test scenarios:**
  1. Corrupt cache-v6.json (truncate it mid-JSON, replace `state` with
     `null`, etc.) — verify `[]` and one warn line, not a crash.
  2. Cache-v6.json with 10 000 documents → verify parse latency stays
     reasonable (the parser does single `JSON.parse` of the whole
     file).
  3. Set `OPENCLAW_SUPPRESS_PROBE_WARNINGS=1` and confirm warn-once
     silenced (`local-db.ts:116-118`).
  4. Run the leads-people flow with `since` set to one day ago; verify
     only new transcripts are pulled.
  5. Symlink `cache-v6.json` to a 2 GB JSON file — does the parser
     refuse / OOM? (UNKNOWN — no size cap visible.)
- **Open questions for the operator:**
  - Is there a "Granola unavailable, suggest installing" UX anywhere?
    Today it's silent.
  - Should we cache the parsed transcripts so re-reads don't re-parse
    the whole cache file?

---

### 7. Knowledge page UI (`/knowledge`)

- **Goal:** Operator-facing view of "what does the KG contain".
- **Files:**
  - `dashboard/src/app/knowledge/page.tsx` (server component, 35 LOC).
  - `dashboard/src/components/knowledge/KnowledgeClient` (UNKNOWN path —
    referenced at `page.tsx:1`, lives under
    `dashboard/src/components/knowledge/`).
  - `dashboard/src/lib/dashboard/live-data.ts:561-567`
    (`loadKnowledgeStats` — gbrain stats with cache).
- **APIs / commands / cron:** Server-rendered via `loadKnowledgeStats()`,
  no client API call on initial load.
- **What works:**
  - Shows pages / chunks / embedded counts from gbrain stats.
  - Distinguishes "0 pages indexed" (operationally fine) vs "probe
    failed" (gbrain CLI broken) — E2-15 fix at `page.tsx:14-19`.
- **What's broken / unfinished:**
  - **`graphNodes` and `graphEdges` are hardcoded `[]`** with comment
    E2-16: "loaders aren't implemented yet"
    (`knowledge/page.tsx:25-29`). The graph viz is a no-op.
  - `factsByCategory` is `{ all: [] }` — same.
  - `tags` is `[]` — no tag loader.
  - `react-force-graph-2d` console warning ("canvas2d unsupported")
    documented in `KNOWN_ISSUES.md:26`.
- **Required env / secrets / external services:** `GBRAIN_BIN` (only
  for non-empty stats — degrades to "stats unavailable" otherwise).
- **How to run it locally:** `cd dashboard && bun run dev`, browse to
  `http://127.0.0.1:18790/knowledge`.
- **Stress-test scenarios:**
  1. Load page with gbrain stopped — should render "stats unavailable"
     without 500.
  2. Load page with gbrain returning 1M pages — verify cache (10 s) is
     hit on re-render.
  3. Open browser devtools → no console errors beyond the documented
     `canvas2d` warning.
  4. View via mobile viewport — confirm `/knowledge` is in the mobile
     nav (BUG_AUDIT mentions `/origami` and `/drafts` were missing —
     UNKNOWN if `/knowledge` is too).
- **Open questions for the operator:**
  - Are the graph/facts loaders intentionally deferred to a future
    milestone, or were they lost in a merge?
  - What's the intended interaction model — read-only browser, or
    edit-and-write (e.g. "promote this fact to Hyper")?

---

### 8. `/api/kg/*` routes

- **Goal:** HTTP surface for the KG. Used by the dashboard's Knowledge
  client, the chat tools, and direct curl.
- **Files / what each does:**
  - `dashboard/src/app/api/kg/fact/route.ts` (POST) — write a dashboard
    fact: gbrain `put` with slug `dashboard-fact-<slug>-<ts>`.
  - `dashboard/src/app/api/kg/graph/route.ts` (GET) — KGStore.graph()
    with `since/actor/limit` query params; redacts errors via
    `respondError`.
  - `dashboard/src/app/api/kg/page/route.ts` (GET) — gbrain `get <slug>`;
    slug validated (max 256, regex, no `..`).
  - `dashboard/src/app/api/kg/search/route.ts` (GET) — KGStore.search()
    or direct `gbrain query` if `backend=gbrain`.
  - `dashboard/src/app/api/kg/stats/route.ts` (GET) — gbrain `stats`
    parsed via `parseStats`.
  - `dashboard/src/app/api/kg/sweep-stale/route.ts` (POST) — gbrain
    `embed --stale`; 429 if a sweep is already in flight.
- **APIs / commands / cron:**
  - All require auth via `withRouteAuth` or `requireRouteAuth`.
  - All call `ensureBooted()` first.
  - No cron — sweep-stale is operator-triggered (the boot embed-sweep
    interval at `boot.ts:114-117` is the auto path).
- **What works:**
  - Slug + query length caps consistent across routes.
  - Sweep-stale in-flight guard prevents pile-ups.
  - Stats cache amortizes gbrain spawn cost.
- **What's broken / unfinished:**
  - `/api/kg/search?backend=gbrain` and `?backend=mem0` use different
    response shapes (`{hits}` vs `{results}`). UI consumers must branch.
  - `/api/kg/page` returns 404 on stderr matching `/not found|no such
    page/i` — fragile pattern match.
  - `/api/kg/fact` returns 500 with `r.stderr` body — could leak gbrain
    internals (BUG_AUDIT #048 redacts mem0 errors, but the fact route
    isn't covered).
  - No `/api/kg/delete` — no way to remove a fact via API.
- **Required env / secrets / external services:** `OPENCLAW_TOKEN` for
  auth, `GBRAIN_BIN` for all gbrain-backed routes.
- **How to run it locally:**
  ```bash
  T="$OPENCLAW_TOKEN"
  curl -fsS "http://127.0.0.1:18790/api/kg/stats" -H "X-OpenClaw-Token: $T"
  curl -fsS "http://127.0.0.1:18790/api/kg/search?q=test&limit=5" -H "X-OpenClaw-Token: $T"
  curl -fsS -X POST "http://127.0.0.1:18790/api/kg/fact" \
    -H "X-OpenClaw-Token: $T" -H 'content-type: application/json' \
    -d '{"title":"smoke","content":"hello world"}'
  curl -fsS -X POST "http://127.0.0.1:18790/api/kg/sweep-stale" -H "X-OpenClaw-Token: $T"
  ```
- **Stress-test scenarios:**
  1. Replay 1000 distinct `POST /api/kg/fact` calls. Verify gbrain
     queue doesn't lock up; verify duplicate slug behavior (timestamp
     suffix should make each unique).
  2. POST `/api/kg/fact` with a 1 MB body — currently no body size cap
     visible at this route (BUG_AUDIT mentions `boundedJsonBody` helper
     exists but isn't used here).
  3. Hit `/api/kg/page?slug=../../../etc/passwd` — must 400 (verified
     at `page/route.ts:39-46`).
  4. Hit `/api/kg/search?q=` (empty) — must 400.
  5. Send 100 concurrent `/api/kg/stats` — verify stats cache holds and
     only one gbrain spawn fires per cache window.
- **Open questions for the operator:**
  - Should `/api/kg/fact` redact gbrain stderr like `/api/kg/graph` does?
  - Add `/api/kg/delete` or `/api/kg/page DELETE`?
  - Lock down `/api/kg/sweep-stale` to admins only?

---

### 9. memory_audit flow

- **Goal:** Snapshot dashboard heap/RSS/CPU/system memory on a
  15-minute cron. Append JSONL. Alert on threshold breach + 1-h trend
  leak.
- **Files:**
  - `dashboard/src/lib/flows/memory-audit.ts` (full handler, 253 LOC).
  - `dashboard/src/lib/flows/registry.ts:171-180` (registry entry,
    default cron `*/15 * * * *`).
- **APIs / commands / cron:**
  - Triggered by the in-process scheduler (`lib/flows/scheduler.ts`) per
    `automations.json` config.
  - Manual: `POST /api/flows/memory_audit`.
  - JSONL output: `~/.openclaw/memory-audit/history.jsonl`.
- **What works:**
  - Snapshot format (`memory-audit.ts:19-31`):
    `ts, rssMB, heapUsedMB, heapTotalMB, externalMB, arrayBuffersMB,
    uptimeSec, sysUsedPct, load1, cpuPct, pid` — one JSON object per
    line, append-only.
  - 1-h trend (last ≥ 4 samples within 60 min) flags RSS growth > 200
    MB/h as a warn finding (`memory-audit.ts:179-191`).
  - File rotation at 8 MB → keep last 5000 lines
    (`memory-audit.ts:111-122`).
  - Telegram notify on warn/error if `notify.channel === "telegram"`.
  - 50 ms async sleep replaces busy-spin CPU calc (D-17 fix at
    `memory-audit.ts:62-66`).
- **What's broken / unfinished:**
  - **First-run UX:** "history.jsonl missing, creating" is normal
    (KNOWN_ISSUES.md:52) but the trend logic short-circuits until 4+
    samples exist (~45 min after first boot). UNKNOWN whether the flow
    surfaces this.
  - The thresholds (`MEMORY_AUDIT_RSS_WARN_MB` 1024 / `RSS_ERROR_MB`
    2048) are env-tunable but not documented in `ENV_REFERENCE.md`.
  - The error-action suggested is `launchctl kickstart -k
    gui/501/ai.openclaw.dashboard` (`memory-audit.ts:141`) — hardcoded
    uid 501. Will fail on any machine where the operator isn't uid 501.
  - No prometheus / JSON metrics endpoint that re-exports recent
    snapshots.
- **Required env / secrets / external services:**
  - Optional: `MEMORY_AUDIT_RSS_WARN_MB`, `MEMORY_AUDIT_RSS_ERROR_MB`.
  - Optional: `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID` (for notify).
  - Write access to `~/.openclaw/memory-audit/`.
- **How to run it locally:**
  ```bash
  curl -fsS -X POST 'http://127.0.0.1:18790/api/flows/memory_audit' \
    -H "X-OpenClaw-Token: $OPENCLAW_TOKEN" -d '{}'
  cat ~/.openclaw/memory-audit/history.jsonl | tail -3 | jq
  ```
- **Stress-test scenarios:**
  1. Force RSS over the warn threshold (allocate big buffers in a
     dev-only route) and trigger the flow — verify finding emitted.
  2. Pre-seed history.jsonl with 4 snapshots showing RSS growth of 250
     MB across 1 h timestamps; trigger flow; verify trend warn fires.
  3. Append 10 000 bogus lines to history.jsonl; trigger; verify
     rotation reduces file to 5000 lines.
  4. Run the flow under bun's heap-profile mode for 1 h; verify the
     flow itself doesn't grow RSS (the static audit in `MEMORY_AUDIT.md`
     says it's clean, but no runtime soak was done — see
     `MEMORY_AUDIT.md:160-176`).
  5. Concurrent triggers from manual + cron + Telegram-test path —
     verify `appendJsonlLine` (file-lock based) prevents interleaved
     writes.
- **Open questions for the operator:**
  - Should the launchctl-kickstart command in the error message become
    a one-click "Restart dashboard" button in the UI?
  - Should this flow start a node `inspector` heap snapshot when RSS
    crosses the error threshold, so leaks can be diagnosed?

---

## Data lifecycle — where state persists, backup story

| State | Path | Owner | Format | Backup story |
|-------|------|-------|--------|--------------|
| KG pages, embeddings, typed links | `~/.gbrain/brain.pglite/` | gbrain CLI | PGLite directory (Postgres on WASM) | **No backup tooling.** Snapshot the dir while gbrain is not running. The lock is per-directory. |
| Audit log mirror (FTS5 fallback for KGStore.search) | `~/.openclaw/dashboard/audit.sqlite` | `audit-log.ts` | SQLite WAL | Out of scope (covered by separate handoff doc). Used by KGStore.search as fallback (`mem0.ts:220-237`). |
| Memory audit snapshots | `~/.openclaw/memory-audit/history.jsonl` | `memory-audit.ts` | JSONL append-only, rotated at 8 MB / 5000 lines | None. Disposable. |
| Origami runs + ledger | `env.ORIGAMI_DB` = `~/.openclaw/dashboard/origami.sqlite` | `origami/db.ts` | SQLite | Run-scoped data; safe to delete to reset. |
| Granola transcripts (source) | `~/Library/Application Support/Granola/cache-v6.json` | Granola macOS app | JSON, dashboard read-only | Granola handles its own; dashboard never mutates. |
| Leads-people watermark for Granola ingest | inside leads-people DB (out of scope) | `leads-people/db.ts` | SQLite | Incremental — safe to reset. |
| Hyper state | external (Hyper desktop app + cloud) | n/a | n/a | the operator's responsibility — out of dashboard hands. |
| gbrain stats cache | in-process memory only | `gbrain.ts:161-164` | TS object | Volatile by design. 10 s TTL. |

**RSS / heap behavior (from `MEMORY_AUDIT.md`):**

- Static audit found 20/22 surfaces clean, 1 fix-required (LinkedIn
  `REGISTRY` map — out of this scope), 1 deferred. None of the issues
  were in mem0/gbrain/origami/granola/hyper. (`MEMORY_AUDIT.md:139-148`)
- `gbrain.ts:gbrainQueue` is bounded (single-slot serial chain),
  failures don't dead-end (`MEMORY_AUDIT.md:40`). Confirmed safe.
- Stats cache has explicit 10 s TTL + 30 s failure backoff — bounded.
- Origami's `pendingEvents: OrigamiEvent[]` is drained between awaits
  (`agent.ts:255-257`) — not a leak.
- **Runtime audit not performed** (`MEMORY_AUDIT.md:160-176`). The
  contractor should run the recommended soaks:
  1. 24-h soak with normal usage; RSS should stay within +50 MB of
     baseline.
  2. Heap snapshot before/after sustained ingest burst — confirm
     `gbrainPutQueue` / `mem0PutQueue` chain doesn't retain old
     promises.
  3. 100 start/stop cycles of `runEmbedSweep` (manual `kg/sweep-stale`)
     — verify no growth.

---

## Cross-cutting concerns

**Eventual consistency:**
- JSONL events → audit DB (sync inside watcher) → gbrain (async
  fire-and-forget) (`jsonl-watcher.ts:472-477`). A gbrain write failure
  is logged and persisted to a retry log (`appendGbrainRetry`). Search
  results from `/api/kg/search` can therefore lag audit by an unknown
  amount under load.
- Boot embed sweep every 5 min (`boot.ts:51-89`) computes embeddings
  for newly-ingested pages. Until that runs, `gbrain query` (which uses
  embeddings) may return fewer hits than expected. The dashboard puts
  with `--no-embed` for speed (`mem0.ts:194-198`).

**Vector index size:**
- No metrics on `~/.gbrain/brain.pglite/` size today. UNKNOWN whether
  pgvector has been ANALYZE'd, what IVF/HNSW params are, or whether
  there's a vacuum cron. the operator to clarify.
- `getGbrainStatsCached` reports `pages`, `chunks`, `embedded`, `links`
  — surfaces in `/knowledge` and `/api/kg/stats`. The "embedded"
  number divided by "chunks" tells you how far behind embeddings are.

**Embedding model dependency:**
- The embedding model is chosen *inside the gbrain CLI* — not visible
  to the dashboard. UNKNOWN model. The dashboard cannot rotate models
  without coordinating with the gbrain package.

**Concurrency primitives:**
- `gbrain.ts:gbrainQueue` (lock acquisition, 15 s wait timeout) +
  `gbrainPutQueue` (single-slot serial chain for put-only callers) +
  `mem0PutQueue` (additional serializer in `mem0.ts`, nested inside
  `gbrainQueue`). Triple-stacked. Works but is fragile — recommend
  consolidating into one queue with one timeout policy.

**Auth model:**
- All `/api/kg/*` routes require `OPENCLAW_TOKEN` via
  `withRouteAuth/requireRouteAuth`. Confirmed in each route file.

**External binary dependencies:**
- gbrain (npm/bun), claude (Anthropic CLI), peekaboo (for unrelated
  vision), codex (CLI). None vendored. New machine = manual install.

---

## Suggested order of attack for the contractor

1. **Verify the install.** Run `~/.bun/bin/gbrain --help`,
   `/opt/homebrew/bin/claude --version`, and confirm
   `~/.gbrain/brain.pglite/` exists and is non-empty. If gbrain is
   missing, *everything* in this scope degrades silently. Ask the operator
   for the gbrain package name and install instructions.

2. **Smoke each API.** Run the curl commands in §3, §4 (Hyper smoke),
   §5 (Origami curl), §8 (all `/api/kg/*`), §9 (memory_audit). Note
   which return 200 vs 502/500. Update this doc with reality.

3. **Wire the empty UI loaders.** `knowledge/page.tsx:25-29` has
   hardcoded `[]` for nodes/edges/factsByCategory/tags. Either
   implement the loaders (use `KGStore.graph()` for nodes/edges; build
   a fact loader from gbrain `list --type fact`) or document that the
   `/knowledge` page is "stats only" by design.

4. **Implement `gbrainGraphQuery` and `gbrainList`.** Two stubs in
   `mem0.ts:97-111`. Without them, the typed-link overlay in the graph
   is dead. Need the corresponding gbrain CLI subcommands first — ask
   the operator whether they exist.

5. **Delete Qdrant.** Remove `env.QDRANT_URL/QDRANT_COLLECTION`,
   `checkQdrant`, `HealthReport.qdrant`, and the ARCHITECTURE.md
   diagram lines. Pure cleanup; risk-free per `/api/health/route.ts:162-169`.

6. **Stress-test Hyper.** The shell-out-to-`claude` design is the
   biggest unknown. Verify: timeout escalation, big-stdout OOM, MCP
   unavailable, Hyper muted. These are real production scenarios.

7. **Run the deferred memory soaks** from `MEMORY_AUDIT.md:160-176`.
   24-h normal usage; ingest burst heap snapshots; 100 sweep cycles.

8. **Origami partial-run resumption.** Disconnect-and-resume is missing;
   either build it (poll-based UI fallback) or document the limitation.

9. **Consolidate gbrain queues.** Three nested serializers
   (`gbrainQueue`, `gbrainPutQueue`, `mem0PutQueue`) are a foot-gun.
   Pick one queue, one timeout policy.

10. **Audit Granola schema resilience.** Have the operator share a real
    `cache-v6.json` (sanitized); compare to the assumptions in
    `local-db.ts`. Add a test against the real schema.

11. **Backup story for `~/.gbrain/brain.pglite/`.** Today there's none.
    A nightly tar-gz to `~/.openclaw/backups/` would be cheap and
    valuable. Pair with a `gbrain doctor` health check.

12. **`/api/kg/delete`.** No way to remove a stale fact from the KG
    without dropping the whole DB. Add a DELETE route or a `gbrain rm`
    invocation behind it.
