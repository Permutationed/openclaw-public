/**
 * Stream 2 / Agent 1 (routes lane) — structural source-text assertions
 * for BUG_AUDIT fixes that don't have a clean unit-testable surface.
 * Pattern matches `src/tests/health-audit-guard.test.ts`'s approach
 * for #127 — read the source string, verify the fix is present.
 *
 * Each test names the BUG_AUDIT id it pins. If a regression flips a
 * file back to its pre-fix shape, the test fails loud.
 */

import { test, expect, describe } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const repoRoot = process.cwd();
function readSrc(rel: string): string {
  return readFileSync(join(repoRoot, rel), "utf8");
}

describe("BUG_AUDIT P1 fixes (#006-#013)", () => {
  test("#006 — login route passes secure: requestIsSecure(req) to buildSessionSetCookie", () => {
    const src = readSrc("src/app/api/auth/login/route.ts");
    expect(src).toContain("requestIsSecure(req)");
    // Codex adv #10 added scope: SESSION_SCOPE_RW on a separate line.
    // Assert both `buildSessionSetCookie(` and `secure: requestIsSecure(req)`
    // appear together (multi-line invocation allowed).
    expect(src).toMatch(
      /buildSessionSetCookie\(\s*\{[^}]*secure:\s*requestIsSecure\(req\)/s,
    );
    // Must not still call buildSessionSetCookie() with no args anywhere.
    expect(src).not.toMatch(/buildSessionSetCookie\(\)\s*[,)]/);
  });

  test("#007 — git commit route refuses without explicit paths and stages only those paths", () => {
    const src = readSrc("src/app/api/actions/git/route.ts");
    // The buggy `git add -A` for commit must be gone.
    const commitRegion = src.split('case "commit":')[1]?.split('case "push":')[0] ?? "";
    expect(commitRegion).not.toContain('git(["add", "-A"])');
    expect(commitRegion).toContain('git(["add", "--", ...paths])');
    expect(commitRegion).toContain("paths.length === 0");
  });

  test("#008 — chat git_op commit refuses without paths and uses sanitizeGitPaths", () => {
    const src = readSrc("src/app/api/chat/route.ts");
    expect(src).toContain("sanitizeGitPaths(args.paths)");
    // The `add -A` inside the chat git_op commit handler must be gone.
    // Find the git_op case body start and look at the commit subbranch.
    const idx = src.indexOf('case "git_op":');
    expect(idx).toBeGreaterThan(0);
    const region = src.slice(idx, idx + 6000);
    expect(region).toContain('gitOp(["add", "--", ...paths])');
    expect(region).toContain("paths.length === 0");
  });

  test("#009 — pacer route uses boundedJsonBody with object-shape gate", () => {
    const src = readSrc("src/app/api/channels/[channel]/pacer/route.ts");
    expect(src).toContain("boundedJsonBody");
    expect(src).toContain("isPacerLike");
    // Must not still cast req.json() directly to PacerConfig.
    expect(src).not.toMatch(/await req\.json\(\)\) as Partial<PacerConfig>/);
  });

  test("#010 — email queue rejects empty recipient list", () => {
    const src = readSrc("src/app/api/channels/[channel]/queue/route.ts");
    expect(src).toContain("at least one recipient required");
    expect(src).toContain("payload.to.length === 0");
  });

  test("#011 — x post-delete validates tweetId/tweetUrl shape", () => {
    const src = readSrc("src/app/api/channels/x/post-delete/route.ts");
    expect(src).toContain("tweetIdFromUrl");
    expect(src).toContain("TWEET_ID_RE");
    expect(src).toContain("must be a numeric snowflake");
  });

  test("#012 — LinkedIn sender enforces upper bounds on pacing knobs", () => {
    const src = readSrc("src/app/api/linkedin/campaigns/[slug]/sender/route.ts");
    expect(src).toContain("LIMITS_LI_SENDER");
    expect(src).toContain("perDayMax");
    expect(src).toContain("burstTotalMax");
    expect(src).toContain("burstWindowMinutesMax");
    expect(src).toContain("jitterMinutesMax");
    // intOption must accept the new max param
    expect(src).toMatch(/intOption\(value:\s*unknown,\s*fallback:\s*number,\s*min:\s*number,\s*max\?:\s*number\)/);
  });

  test("#013 — LinkedIn DM/post/post-delete wrap audit append in try/catch", () => {
    for (const path of [
      "src/app/api/linkedin/dm/route.ts",
      "src/app/api/linkedin/post/route.ts",
      "src/app/api/linkedin/post-delete/route.ts",
    ]) {
      const src = readSrc(path);
      // The audit append must be inside a try and the catch must
      // log instead of returning a 500.
      expect(src).toContain("BUG_AUDIT #013");
      expect(src).toMatch(/try\s*\{[\s\S]*appendEvent\(/);
      expect(src).toContain("audit append failed");
    }
  });
});

describe("BUG_AUDIT P2 fixes (#055-#083)", () => {
  test("#055 — file route uses respondError for read failures", () => {
    const src = readSrc("src/app/api/file/route.ts");
    expect(src).toContain("respondError");
    expect(src).not.toMatch(/error:\s*\(err as Error\)\.message[^,]*\},\s*\{\s*status:\s*404\s*\}/);
  });

  test("#056 — sessions sniffJsonl wraps read in try/finally with close", () => {
    const src = readSrc("src/app/api/sessions/route.ts");
    // The fh.close() must be in a finally
    const sniffSection = src.split("async function sniffJsonl")[1] ?? "";
    expect(sniffSection).toMatch(/try\s*\{[\s\S]*?finally\s*\{[\s\S]*?fh\.close\(\)/);
  });

  test("#057 — sessions id-lookup catch returns generic message", () => {
    const src = readSrc("src/app/api/sessions/route.ts");
    expect(src).toContain("session lookup failed");
    expect(src).not.toMatch(/error:\s*\(err as Error\)\.message,\s*id,/);
  });

  test("#058 — system/history catch returns generic 'history read failed'", () => {
    const src = readSrc("src/app/api/system/history/route.ts");
    expect(src).toContain("history read failed");
  });

  test("#059 — app-janitor essential list is validated/capped at boundary", () => {
    const src = readSrc("src/app/api/actions/app-janitor/route.ts");
    expect(src).toContain("MAX_ESSENTIAL_COUNT");
    expect(src).toContain("MAX_ESSENTIAL_LEN");
    expect(src).toContain(".slice(0, MAX_ESSENTIAL_COUNT)");
  });

  test("#060 — app-janitor catch returns generic message", () => {
    const src = readSrc("src/app/api/actions/app-janitor/route.ts");
    expect(src).toContain("app-janitor request failed");
    expect(src).not.toMatch(/String\(\(err as Error\)\?\.message \?\? err\)/);
  });

  test("#061 — cron route uses an env allowlist, not full process.env spread", () => {
    const src = readSrc("src/app/api/actions/cron/route.ts");
    expect(src).toContain("CRON_CHILD_ENV_ALLOWLIST");
    expect(src).not.toMatch(/childEnv:\s*NodeJS\.ProcessEnv\s*=\s*\{\s*\.\.\.process\.env\s*\}/);
  });

  test("#062 — cron route does not echo child stderr in error responses", () => {
    const src = readSrc("src/app/api/actions/cron/route.ts");
    // The four catch sites must surface stable codes.
    expect(src).toContain("cron list failed");
    expect(src).toContain("cron add failed");
    expect(src).toContain("cron delete failed");
    // The `: ${stderr}` splice in the JSON-parse failure must be gone.
    expect(src).not.toMatch(/stderr\s*\?\s*`:\s*\$\{stderr\}`/);
  });

  test("#062b — cron POST keeps non-mutating op=list verifier path", () => {
    const src = readSrc("src/app/api/actions/cron/route.ts");
    const opListIdx = src.indexOf('stringFrom(body.op).trim().toLowerCase() === "list"');
    const scheduleIdx = src.indexOf("const schedule = stringFrom(body.schedule)");
    expect(opListIdx).toBeGreaterThan(-1);
    expect(scheduleIdx).toBeGreaterThan(opListIdx);
    expect(src).toContain("return NextResponse.json({ crons: await listCrons() });");
  });

  test("#062c — cron op=list verifier trims and lowercases the operation", () => {
    const src = readSrc("src/app/api/actions/cron/route.ts");
    expect(src).toContain('stringFrom(body.op).trim().toLowerCase() === "list"');
    expect(src).not.toContain('body.op === "list"');
  });

  test("#062d — cron op=list verifier reuses the read-only list shape", () => {
    const src = readSrc("src/app/api/actions/cron/route.ts");
    const listFnIdx = src.indexOf("async function listCrons()");
    const postListIdx = src.indexOf("return NextResponse.json({ crons: await listCrons() });");
    expect(listFnIdx).toBeGreaterThan(-1);
    expect(postListIdx).toBeGreaterThan(listFnIdx);
    expect(src).not.toContain("return NextResponse.json({ crons: await openclawCron");
  });

  test("#063 — audit POST caps kind/what and bounds ts window", () => {
    const src = readSrc("src/app/api/audit/route.ts");
    expect(src).toContain("MAX_KIND_LEN");
    expect(src).toContain("MAX_WHAT_LEN");
    expect(src).toContain("TS_BACK_WINDOW_MS");
    expect(src).toContain("TS_FORWARD_WINDOW_MS");
    expect(src).toContain("ts outside accepted window");
  });

  test("#064 — chat + draft routes use principalKeyFromRequest", () => {
    const chatSrc = readSrc("src/app/api/chat/route.ts");
    expect(chatSrc).toContain("principalKeyFromRequest");
    expect(chatSrc).not.toMatch(/"chat:"\s*\+\s*\(request\.headers\.get\("authorization"\)/);
    const draftSrc = readSrc("src/app/api/channels/[channel]/draft/route.ts");
    expect(draftSrc).toContain("principalKeyFromRequest");
    expect(draftSrc).not.toMatch(/req\.headers\.get\("authorization"\)\s*\?\?\s*req\.headers\.get\("cookie"\)/);
  });

  test("#065 — channel draft route uses boundedJsonBody and prompt cap", () => {
    const src = readSrc("src/app/api/channels/[channel]/draft/route.ts");
    expect(src).toContain("boundedJsonBody");
    expect(src).toContain("MAX_DRAFT_BODY");
    expect(src).toContain("MAX_PROMPT_CHARS");
  });

  test("#066 — chat POST uses boundedJsonBody", () => {
    const src = readSrc("src/app/api/chat/route.ts");
    expect(src).toContain("boundedJsonBody");
    expect(src).toContain("MAX_CHAT_BODY");
  });

  test("#067 — bedrock stream's cancel propagates to internalAbortBedrock", () => {
    const src = readSrc("src/app/api/chat/route.ts");
    expect(src).toContain("internalAbortBedrock");
    expect(src).toContain("internalAbortBedrock.abort()");
    // Ensure the bedrockTurn / executeTool calls in the bedrock stream
    // use the internal abort, not the raw input.signal.
    expect(src).toContain("bedrockTurn(messages, systemPrompt, tools, internalAbortBedrock.signal)");
  });

  test("#068 — search_knowledge clamps limit to KG_LIMIT_MAX", () => {
    const src = readSrc("src/app/api/chat/route.ts");
    expect(src).toContain("KG_LIMIT_MAX");
    expect(src).toContain("Math.min(KG_LIMIT_MAX");
  });

  test("#069 — CSV import JSON path uses boundedJsonBody", () => {
    const src = readSrc("src/app/api/channels/[channel]/source/import/route.ts");
    expect(src).toContain("boundedJsonBody");
    expect(src).toContain("MAX_IMPORT_BYTES");
  });

  test("#070 — campaign refresh validates slug + clamps cap/errorBudget", () => {
    const src = readSrc("src/app/api/channels/[channel]/source/refresh/route.ts");
    expect(src).toContain("assertSafeSlug");
    expect(src).toContain("REFRESH_CAP_MAX");
    expect(src).toContain("REFRESH_ERR_BUDGET_MAX");
  });

  test("#071 — worker start serializes via withFileLock", () => {
    const src = readSrc("src/app/api/channels/[channel]/worker/start/route.ts");
    expect(src).toContain("withFileLock(startLockKey(channel)");
  });

  test("#072 — x status loadList tail-reads at most MAX_TAIL_BYTES", () => {
    const src = readSrc("src/app/api/channels/x/status/route.ts");
    expect(src).toContain("MAX_TAIL_BYTES");
    expect(src).toContain("readSync(fd");
  });

  test("#073 — x topics caps per-request count and per-topic length", () => {
    const src = readSrc("src/app/api/channels/x/topics/route.ts");
    expect(src).toContain("MAX_TOPICS_PER_REQUEST");
    expect(src).toContain("MAX_TOPIC_CHARS");
    // dedupe set must be present
    expect(src).toContain("seen.has(key)");
  });

  test("#074 — email campaign create caps body and validates schedule", () => {
    const src = readSrc("src/app/api/email/campaigns/route.ts");
    expect(src).toContain("MAX_CSV_BYTES");
    expect(src).toContain("MAX_ROSTER_ROWS");
    expect(src).toContain("MAX_REQ_BODY_BYTES");
    // Must reject past scheduled timestamps
    expect(src).toContain("ts <= Date.now()");
  });

  test("#075 — campaign delete returns 404 for missing campaigns", () => {
    const src = readSrc("src/app/api/email/campaigns/[slug]/route.ts");
    // The previous "exists && action !== 'delete'" guard must be gone.
    expect(src).not.toMatch(/!exists\s*&&\s*action\s*!==\s*"delete"/);
    expect(src).toContain("BUG_AUDIT #075");
  });

  test("#076 — followup queue POST holds withFileLock around dedupe+append", () => {
    const src = readSrc("src/app/api/email/campaigns/[slug]/review/leads/route.ts");
    expect(src).toContain("withFileLock(queuePath");
  });

  test("#077 — email draft route caps body + threadText size", () => {
    const src = readSrc("src/app/api/channels/email/draft/route.ts");
    expect(src).toContain("MAX_THREAD_CHARS");
    expect(src).toContain("MAX_INSTR_CHARS");
    expect(src).toContain("boundedJsonBody");
  });

  test("#078 — email research route clamps cap/errorBudget", () => {
    const src = readSrc("src/app/api/channels/email/source/research/route.ts");
    expect(src).toContain("RESEARCH_CAP_MAX");
    expect(src).toContain("RESEARCH_ERR_BUDGET_MAX");
    expect(src).toContain("research failed");
    expect(src).not.toMatch(/error:\s*\(err as Error\)\.message\s*\?\?\s*"research failed"/);
  });

  test("#079 — draft-maker send validates email + caps fields", () => {
    const src = readSrc("src/app/api/email/draft-maker/send/route.ts");
    expect(src).toContain("EMAIL_RE");
    expect(src).toContain("MAX_TO_CHARS");
    expect(src).toContain("MAX_BODY_CHARS");
    expect(src).toContain("not a valid email address");
  });

  test("#080 — notify route caps telegram + email body lengths", () => {
    const src = readSrc("src/app/api/notify/route.ts");
    expect(src).toContain("TELEGRAM_MAX_CHARS");
    expect(src).toContain("EMAIL_NOTIFY_MAX_CHARS");
  });

  test("#081 — x-likes run returns non-200 for ok:false outcomes", () => {
    const src = readSrc("src/app/api/x-likes/run/route.ts");
    expect(src).toContain("status: result.ok ? 200 : 502");
  });

  test("#082 — x-likes kb scraper failure returns generic message", () => {
    const src = readSrc("src/app/api/x-likes/kb/route.ts");
    expect(src).toContain("BUG_AUDIT #082");
    // Must NOT splice the raw message into the response anymore.
    expect(src).not.toMatch(/error:\s*`fetch failed:\s*\$\{\(err as Error\)\.message\}/);
  });

  test("#083 — origami SSE error frame uses public 'origami run failed' message", () => {
    const src = readSrc("src/app/api/origami/run/route.ts");
    expect(src).toContain("origami run failed");
    expect(src).toContain('code: "internal_error"');
  });
});

describe("BUG_AUDIT P3 fixes (#136-#138)", () => {
  test("#136 — constantTimeEqual hashes both inputs through HMAC equalization", () => {
    const src = readSrc("src/lib/auth-helpers.ts");
    expect(src).toContain("createHmac");
    expect(src).toContain("EQUALIZE_KEY");
    expect(src).toContain("BUG_AUDIT #136");
  });

  test("#137 — audit-guard uses constantTimeEqual instead of ===", () => {
    const src = readSrc("src/lib/audit-guard.ts");
    expect(src).toContain('import { constantTimeEqual } from "@/lib/auth-helpers"');
    expect(src).toContain("constantTimeEqual(supplied, expected)");
    // The plain `supplied === expected` must be gone.
    expect(src).not.toMatch(/return\s+supplied\s*===\s*expected/);
  });

  test("#138 — health route's unauth path returns liveness-only payload, not ok:true", () => {
    const src = readSrc("src/app/api/health/route.ts");
    expect(src).toContain("alive: true");
    expect(src).toContain('scope: "liveness-only"');
    // The previous `{ ok: true }` for the unauth branch must be gone.
    const guardRegion = src.split("if (!guard.ok)")[1]?.split("try {")[0] ?? "";
    expect(guardRegion).not.toMatch(/Response\.json\(\{\s*ok:\s*true\s*\}/);
  });
});
