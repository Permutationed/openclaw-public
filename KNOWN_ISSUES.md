# Known issues — pre-existing noise that is NOT a bug

These show up in logs / consoles / responses and look like bugs but are
known and intentional (or at least, accepted). **Do not file BUG-NNN entries
for these** unless the symptom is clearly different in this run.

> **Last reviewed:** 2026-05-11, Plan F sweep. Cross-references to
> `.context/codex-fixes/` and `.context/codex-fixes-deeper/` verified
> present on this branch. No entries were closed by the in-flight Plan
> A–E branches at review time; if Plan A lands (CSRF / request-auth) the
> `OPENCLAW_LOCAL_TRUSTED=false` 401 line below can be re-validated.

---

## Log noise

| Pattern | Source | Why it's safe |
|---------|--------|---------------|
| `ffmpeg ... VAD code=255` | huddle voice mirror | FFmpeg quits when no audio for >Ns; LaunchAgent restarts. |
| `telegram getUpdates ... 409 Conflict` | bridge polling | Multiple bridge instances polling — usually a stale tsx process. Kill duplicates with `pkill -f 'tsx.*approval-bridge'`. |
| `qdrant: error sending request` | Mem0 client | Qdrant LaunchAgent not running. Only matters for KG workflows (W-019, C-041, C-042). |
| `Lambda: 401 invalid_api_key` | x-likes / campaign | `LAMBDA_API_KEY` unset. Real bug only if it's set and still 401s. |
| `Hunter: 401` | email-campaign | `HUNTER_API_KEY` unset or expired. |
| `next dev compiled successfully in <Nms>` (twice on first req) | Next 16 + RSC | Initial req triggers two compiles; expected. |
| `Warning: useLayoutEffect does nothing on the server` | Next 16 SSR + lucide-react | Library hasn't migrated to React 19 fully; non-fatal. |
| `react-force-graph-2d: canvas2d is unsupported` | knowledge graph | Headless / no graph data; UI shows empty state. |
| `Playwright: ENOENT codesign` | first browser launch | macOS Gatekeeper; Playwright will re-codesign on retry. |

## HTTP responses

| Endpoint | Response | Why it's safe |
|----------|----------|---------------|
| `/api/health` returning `gateway:"disconnected"` | gateway not installed | Dashboard runs degraded; only sessions / chat features lose data. |
| `/api/flows/email_lead_sweep` returning `{ ok:false, error:"no inbox connected" }` | Outlook OAuth not done | Expected fail-soft — mark `PASS_WITH_NOTES`. |
| `/api/sessions` returning empty array | gateway not connected | Same as above. |
| `/api/x-likes/run` returning 503 with reason `lambda_base_url_unset` | Keychain not seeded | Set var, restart, retry. |
| `/api/auth/login` returning 401 with `OPENCLAW_LOCAL_TRUSTED=false` and no bearer | working as intended | Set Authorization header. |

## Test failures Codex should treat as flaky / re-run once

| Test | Why | Action |
|------|-----|--------|
| `bun test src/lib/leads/__tests__/cost-ledger.test.ts` flaking on day boundary | uses `Date.now()` directly | re-run; if still red, file as bug. |
| Playwright tests in `dashboard/test:e2e` requiring a running browser | not run by `bun run test` | only run if explicitly requested; not a gate failure. |
| `vitest --reporter=hanging-process` warnings | dev only | ignore on `bun run test:vitest`. |

## Flows that are loud at boot but recover

| Flow | First-run noise | Why |
|------|-----------------|-----|
| `screenshot_regression` | "no baselines, capturing initial set" | First run is the baseline; second run is the diff. |
| `memory_audit` | "history.jsonl missing, creating" | Same — first run seeds it. |
| `triage_pr_comments` | "no `gh` PR in current dir" | Conductor workspace isn't on a PR; expected. |
| `self_check` (with `autoFix:false`) | "test plan: 0 commands" | If no recent commits, plan is empty; that's PASS. |

## Things Codex SHOULD file even if they look minor

- Any 5xx from a route that didn't 5xx in `.context/codex-fixes-deeper/codex_bugs.md`.
- Any UI render that shows raw JSON / a stack trace instead of an empty-state.
- Any `console.error` in the browser console for a route loaded via Computer Use (open the inspector once during W-001 and note the baseline).
- Any data loss after a Class A restore (i.e. `diff -qr` shows differences after the restore).
- Any test that times out at >60s (default test timeout is much smaller; >60s means a hang).

## Carry-forward bugs already fixed in prior runs

If a workflow returns a behavior that matches one of these BUG-NNN entries
(in `.context/codex-fixes/codex_bugs.md` or
`.context/codex-fixes-deeper/codex_bugs.md`) — and the fix commit is on
`origin/main` — mark the workflow `RESOLVED_BY_<that-bug-id>` rather than
re-filing.

Codex must read both prior `codex_bugs.md` files before filing any new bug.
The numbering continues monotonically across runs.
