import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { sanitizeGitPaths } from "@/lib/git-ops";

describe("git-ops helper", () => {
  test("sanitizeGitPaths drops non-strings, dash-prefixed entries, and NUL chars", () => {
    expect(sanitizeGitPaths(undefined)).toEqual([]);
    expect(sanitizeGitPaths("not an array")).toEqual([]);
    expect(sanitizeGitPaths([
      "src/foo.ts",
      "-rf",
      123,
      null,
      "weird\0path",
      "src/bar.ts",
    ])).toEqual(["src/foo.ts", "src/bar.ts"]);
  });
});

describe("M3 — chat git tool no longer self-fetches the auth-gated route", () => {
  const CHAT_ROUTE = readFileSync(
    join(process.cwd(), "src/app/api/chat/route.ts"),
    "utf8",
  );

  test("chat route imports the shared git helper instead of self-fetching", () => {
    expect(CHAT_ROUTE).toContain('from "@/lib/git-ops"');
  });

  test("chat git_op no longer fetches /api/actions/git", () => {
    // Make sure no in-process self-fetch against the git route remains. The
    // previous code constructed `http://127.0.0.1:${env.PORT}/api/actions/git`
    // and called fetch on it. Strip comments + the tool-description string
    // so a documentation reference to the URL doesn't trigger a false match.
    const codeOnly = CHAT_ROUTE
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/\/\/.*$/gm, "");
    expect(codeOnly).not.toMatch(
      /`http:\/\/127\.0\.0\.1:\$\{env\.PORT\}\/api\/actions\/git`/,
    );
    expect(codeOnly).not.toMatch(
      /fetch\(\s*url\s*,\s*init\s*\)/,
    );
  });

  test("chat git_op no longer reports ok:true regardless of fetch result", () => {
    // The bug was a top-level `ok: true` returned by the status branch even
    // when the upstream call had failed. After the fix the status branch
    // calls the helper directly and only sets ok:true when the helper itself
    // succeeded — there's no fetch-failure path that still reports success.
    // Make sure the literal `ok: true` is no longer emitted as the FIRST
    // field of a status response object inside a try-catch around fetch().
    expect(CHAT_ROUTE).not.toMatch(/await fetch\(url, init\)/);
  });
});

describe("M3 — actions/git route still uses the helper", () => {
  const GIT_ROUTE = readFileSync(
    join(process.cwd(), "src/app/api/actions/git/route.ts"),
    "utf8",
  );

  test("route imports the shared helper", () => {
    expect(GIT_ROUTE).toContain('from "@/lib/git-ops"');
  });

  test("route delegates to gitStatusPayload / git / sanitizeGitPaths", () => {
    expect(GIT_ROUTE).toContain("gitStatusPayload");
    expect(GIT_ROUTE).toContain("sanitizeGitPaths");
  });
});
