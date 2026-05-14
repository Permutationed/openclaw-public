# Astraea — OpenClaw Dashboard

Local-first agent orchestration dashboard for Astraea. Multi-channel
outbound (email, X, LinkedIn), knowledge graph, pacer-based publishing
pipeline. Next.js + Bun.

## Subprojects

| Dir | What it is |
|---|---|
| `dashboard/` | Next.js app (~80 API routes, 10 pages, in-process flow scheduler). |

*(Several subprojects — approval-bridge, nightly-audit, transfer-mcp,
workspace persona scaffold — are out of scope and have been removed
for this engagement.)*

## Start here

1. **`handoff/README.md`** — index to six feature dossiers (`01-EMAIL.md`
   through `07-BACKEND-INFRA.md`). Each dossier explains what works,
   what's broken, how to run, and stress-test scenarios.

2. **Architecture map:** `ARCHITECTURE.md`. Note the bridge/approval
   sections describe removed subprojects.

3. **Env vars & secrets:** `ENV_REFERENCE.md`. Secrets are loaded at
   runtime from macOS Keychain (`security find-generic-password`) or env
   vars — **never from committed source**. Required envs:
   - `OPENCLAW_TOKEN` (dashboard cookie signing)
   - `LAMBDA_BASE_URL`, `LAMBDA_API_KEY`, `LAMBDA_MODEL` (Qwen)
   - `OPENCLAW_PROFILE_BLURB` (operator persona blurb — see
     `dashboard/src/lib/leads/classifier.ts:24` for the default
     placeholder; set this to a real string in your environment)
   - `OPENCLAW_FROM_ACCOUNTS` (comma-separated outbound email addresses)
   - `HUNTER_API_KEY`, `PERPLEXITY_API_KEY` (optional, channel-specific)
   - Standard cloud keys: `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`,
     `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`

4. **Example config:** `openclaw.example.json`. Copy to
   `~/.openclaw/openclaw.json` and fill in your own values. The example
   file uses `<YOUR_H100_HOST>` and `<REDACTED>` placeholders.

5. **Deploy / install:** `DEPLOYMENT.md`. Two LaunchAgents (long-running
   dashboard + hourly auto-deploy). **Skip the approval-bridge plist** —
   that subproject is not in this repo.

## Quickstart (local dev on macOS)

```bash
cd dashboard
bun install
# Populate the Keychain or env with the secrets above, then:
bun run dev    # serves on http://127.0.0.1:18790
```

The dev script auto-issues a session cookie via `OPENCLAW_LOCAL_TRUSTED=true`
so you can hit the UI without manual auth.

## Test suites

```bash
cd dashboard
bun run test          # bun:test suites
bun run test:vitest   # vitest suites
bun run build         # full Next compile
```

## Verify the tree is clean

```bash
./scrub-test.sh
# expects: PASS: no sensitive literals found.
```

## What's not in this repo

- `~/.openclaw/...` runtime state (sessions, leads.sqlite, audit.sqlite,
  Playwright profiles, JSONL stores). Each component creates these on
  first run.
- Live secrets — loaded at runtime from Keychain / env.
- Operator's planning docs (`.planning/`, `docs/superpowers/plans/`,
  `docs/superpowers/specs/`, codex runbooks). Kept private.
- The Telegram/Slack/Willow/huddle/transfer-mcp subprojects — out of
  scope for this engagement.

## License

Add your license file before publishing.
