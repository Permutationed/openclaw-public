import { promises as fsp } from "node:fs";
import { join } from "node:path";
import OpenAI from "openai";
import { env } from "@/lib/env";
import { runCodexExec } from "@/lib/codex-headless";
import {
  resolveWorkspace,
  git,
  notify,
  timeStep,
  type FlowNotify,
  type FlowResult,
  type FlowStep,
} from "@/lib/flows/_base";
import { shipViaClaude } from "@/lib/flows/ship-via-claude";

export interface SelfCheckArgs {
  workspace?: string;
  since?: string;
  scope?: "recent-commits" | "full-suite" | string[];
  notify?: FlowNotify;
  autoFix?: boolean;
  maxFixes?: number;
  baseUrl?: string;
}

export interface SelfCheckTestPlanItem {
  id: string;
  kind: "curl" | "unit" | "build";
  cmd: string;
  expect: string;
  surface: string;
}

export interface SelfCheckResultItem extends SelfCheckTestPlanItem {
  status: "PASS" | "FAIL";
  evidence: string;
}

export interface SelfCheckData {
  workspace: string;
  since: string;
  changedFiles: string[];
  plan: SelfCheckTestPlanItem[];
  results: SelfCheckResultItem[];
  fixes: Array<{ id: string; prUrl?: string; ok: boolean; error?: string }>;
}

const PLAN_SYS = `You produce a JSON test plan for a regression sweep. INPUT: a list of changed files. OUTPUT: JSON array (no prose, no markdown) where each item is { id, kind, cmd, expect, surface }. kind ∈ {"curl","unit","build"}. cmd is a shell command. expect is a one-line description of what success looks like (HTTP status, output substring, exit code 0). surface is the file path that motivates the test. Bound output to 30 items. Prefer curl for api routes, build for next/tsc gates, unit for *.test.ts files.`;

const STATE_DIR = join(env.HOME, ".openclaw", "dashboard", "self-check");

// Promise-valued lock so concurrent callers await the first run instead of
// both passing the (previously non-atomic) `if (inFlight) ...` check and
// kicking off two simultaneous Codex execs.
let inFlight: Promise<FlowResult<SelfCheckData>> | null = null;
// Hard wall-clock so a hung selfCheckInner doesn't permanently pin the inFlight slot.
const SELF_CHECK_HARD_TIMEOUT_MS = 20 * 60_000;

export async function selfCheck(
  args: SelfCheckArgs,
): Promise<FlowResult<SelfCheckData>> {
  if (inFlight) return inFlight;
  const startedAt = new Date().toISOString();
  const start = Date.now();
  inFlight = (async () => {
    let timer: NodeJS.Timeout | undefined;
    // Pass an AbortSignal so the timeout actively cancels the Codex subprocess instead of leaving it running.
    const ctrl = new AbortController();
    try {
      return await Promise.race<FlowResult<SelfCheckData>>([
        selfCheckInner(args, ctrl.signal),
        new Promise<FlowResult<SelfCheckData>>((resolve) => {
          timer = setTimeout(() => {
            // Cancel the in-flight Codex subprocess (and any other
            // signal-aware step) BEFORE resolving the timeout result.
            ctrl.abort(new Error("self-check hard timeout"));
            resolve({
              ok: false,
              startedAt,
              finishedAt: new Date().toISOString(),
              durationMs: Date.now() - start,
              steps: [],
              data: {
                workspace: "",
                since: "",
                changedFiles: [],
                plan: [],
                results: [],
                fixes: [],
              },
              error: `self-check exceeded hard timeout ${Math.round(SELF_CHECK_HARD_TIMEOUT_MS / 60_000)}m`,
            });
          }, SELF_CHECK_HARD_TIMEOUT_MS);
          if (typeof (timer as { unref?: () => void }).unref === "function") {
            (timer as { unref?: () => void }).unref?.();
          }
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
      // If the inner promise won the race, abort is a no-op for it but
      // ensures any leftover signal-aware sibling work also unwinds.
      ctrl.abort();
    }
  })();
  try {
    return await inFlight;
  } finally {
    inFlight = null;
  }
}

async function selfCheckInner(
  args: SelfCheckArgs,
  signal?: AbortSignal,
): Promise<FlowResult<SelfCheckData>> {
  const startedAt = new Date().toISOString();
  const start = Date.now();
  const steps: FlowStep[] = [];
  const data: SelfCheckData = {
    workspace: "",
    since: "",
    changedFiles: [],
    plan: [],
    results: [],
    fixes: [],
  };

  try {
    const ws = await resolveWorkspace(args.workspace);
    if (!ws.ok) return finish(false, `workspace: ${ws.error}`);
    data.workspace = ws.path;

    await fsp.mkdir(STATE_DIR, { recursive: true });
    const sinceMarkerPath = join(STATE_DIR, "last.json");
    let since = args.since;
    if (!since) {
      try {
        const last = JSON.parse(
          await fsp.readFile(sinceMarkerPath, "utf8"),
        ) as { ts?: string };
        since = last.ts;
      } catch {
        /* default below */
      }
    }
    if (!since) since = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
    data.since = since;

    // Honor args.scope: string[] = literal paths; "full-suite" = let planner derive; "recent-commits" = git log since.
    //   - undefined         : default to "recent-commits"
    if (Array.isArray(args.scope)) {
      data.changedFiles = args.scope.filter((s): s is string => typeof s === "string" && !!s.trim());
    } else if (args.scope === "full-suite") {
      data.changedFiles = ["<full-suite>"];
    } else {
      await timeStep(steps, "git log --since", async () => {
        const r = await git(
          ["log", `--since=${since}`, "--name-only", "--pretty=format:"],
          { cwd: data.workspace },
        );
        if (r.code !== 0) return { ok: false, error: r.stderr };
        const files = Array.from(
          new Set(
            r.stdout
              .split(/\r?\n/)
              .map((l) => l.trim())
              .filter(Boolean),
          ),
        );
        data.changedFiles = files;
        return { ok: true, detail: `${files.length} files` };
      });
    }

    if (data.changedFiles.length === 0) {
      await notify(
        "self_check",
        args.notify,
        `No changes since ${since}; skipping sweep.`,
      );
      return finish(true);
    }

    // Derive test plan via LM (could swap to a deterministic mapper later).
    await timeStep(steps, "derive test plan", async () => {
      const client = new OpenAI({
        apiKey: env.LAMBDA_API_KEY,
        baseURL: env.LAMBDA_BASE_URL,
      });
      const c = await client.chat.completions.create({
        model: env.LAMBDA_MODEL,
        messages: [
          { role: "system", content: PLAN_SYS },
          {
            role: "user",
            content: `BASE_URL=${args.baseUrl ?? `http://127.0.0.1:${env.PORT}`}\nCHANGED FILES (max 50 shown):\n${data.changedFiles.slice(0, 50).join("\n")}`,
          },
        ],
        temperature: 0.1,
        max_tokens: 2000,
      });
      const text = c.choices[0]?.message?.content?.trim() ?? "[]";
      const fence = text.replace(/^```(?:json)?\s*|\s*```\s*$/g, "");
      let parsed: SelfCheckTestPlanItem[] = [];
      try {
        parsed = JSON.parse(fence) as SelfCheckTestPlanItem[];
      } catch {
        const m = fence.match(/\[[\s\S]*\]/);
        if (m) {
          try {
            parsed = JSON.parse(m[0]);
          } catch {
            parsed = [];
          }
        }
      }
      data.plan = parsed.slice(0, 30);
      return { ok: data.plan.length > 0, detail: `${data.plan.length} tests` };
    });

    if (data.plan.length === 0) {
      await notify(
        "self_check",
        args.notify,
        "Test plan derivation produced 0 tests — aborting.",
      );
      return finish(false, "empty plan");
    }

    // Hand to headless codex
    await timeStep(steps, "codex exec run-and-report", async () => {
      const prompt = [
        "You are running a self-check regression sweep on the repo at " +
          data.workspace +
          ".",
        "Run each test below and report PASS/FAIL with the failing assertion verbatim.",
        "Do not modify code — only run and report.",
        "Return a JSON array (no markdown, no prose) where each item is { id, status, evidence }.",
        "",
        JSON.stringify(data.plan, null, 2),
      ].join("\n");
      const r = await runCodexExec({
        prompt,
        cwd: data.workspace,
        timeoutMs: 10 * 60_000,
        json: true,
        // When the outer Promise.race times out, this signal aborts and
        // execFile delivers SIGTERM to the Codex subprocess instead of
        // letting it run to natural completion or the next selfCheck call.
        signal,
      });
      let parsed: Array<{ id?: string; status?: string; evidence?: string }> = [];
      if (r.parsedJson && Array.isArray(r.parsedJson)) {
        parsed = r.parsedJson as typeof parsed;
      } else {
        const m = r.output.match(/\[[\s\S]*\]/);
        if (m) {
          try {
            parsed = JSON.parse(m[0]);
          } catch {
            parsed = [];
          }
        }
      }
      const byId = new Map(data.plan.map((p) => [p.id, p]));
      data.results = parsed
        .filter((x) => x.id && byId.has(x.id))
        .map((x) => ({
          ...(byId.get(x.id!) as SelfCheckTestPlanItem),
          status: (x.status === "PASS" ? "PASS" : "FAIL") as "PASS" | "FAIL",
          evidence: String(x.evidence ?? ""),
        }));
      return {
        ok: r.exitCode === 0 && data.results.length > 0,
        detail: `${data.results.length}/${data.plan.length} reported`,
        error: r.exitCode === 0 ? undefined : r.stderr.slice(0, 300),
      };
    });

    const fails = data.results.filter((r) => r.status === "FAIL");
    const runId = new Date().toISOString().replace(/[:.]/g, "-");
    if (fails.length === 0) {
      const summary = {
        ts: new Date().toISOString(),
        passed: data.results.length,
        failed: 0,
      };
      await fsp.writeFile(sinceMarkerPath, JSON.stringify(summary, null, 2));
      await fsp.writeFile(
        join(STATE_DIR, `${runId}.json`),
        JSON.stringify({ summary, plan: data.plan, results: data.results }, null, 2),
      );
      await notify(
        "self_check",
        args.notify,
        `✅ ${data.results.length} pass / 0 fail`,
      );
      return finish(true);
    }

    if (!args.autoFix) {
      await notify(
        "self_check",
        args.notify,
        `❌ ${fails.length} regression(s):\n${fails
          .slice(0, 5)
          .map((f) => `- ${f.id}: ${f.evidence.slice(0, 120)}`)
          .join("\n")}`,
      );
      await fsp.writeFile(
        join(STATE_DIR, `${runId}.json`),
        JSON.stringify(
          {
            summary: { ts: new Date().toISOString(), failed: fails.length },
            plan: data.plan,
            results: data.results,
          },
          null,
          2,
        ),
      );
      // Report ok:false on unresolved failures so scheduler.lastRunOk is honest.
      return finish(false, `${fails.length} regression(s); autoFix off`);
    }

    // Reverse-bisect: skip auto-fix on tests that have failed for 3 nights
    // running where the prior fixes got reverted (i.e., they keep failing
    // *despite* prior PRs). Record the escalation list and notify.
    const repeatedFails = await detectRepeatedFails(
      fails.map((f) => f.id),
      3,
    );
    const cap = args.maxFixes ?? 5;
    const escalated = repeatedFails.filter((id) =>
      fails.some((f) => f.id === id),
    );
    const toFix = fails.filter((f) => !escalated.includes(f.id)).slice(0, cap);

    // [D-B2 D-7] Pre-flight clean-tree check before invoking shipViaClaude.
    // Previously selfCheck called shipViaClaude with `force: true` for every
    // regression in `toFix`, which enables `git add -A` of any pre-existing
    // dirty files in the workspace (D-B2 D-1). Combined with the per-fix
    // loop, the FIRST PR could contain unrelated wip files (.env*, build
    // artifacts) and SUBSEQUENT PRs build on whatever state the previous
    // left. Now we require a clean tree once up front; if dirty, we record
    // a skip with the dirty file list and notify, rather than auto-staging.
    const dirtyCheck = await git(["status", "--porcelain"], { cwd: data.workspace });
    const isDirty = dirtyCheck.code === 0 && dirtyCheck.stdout.trim().length > 0;
    const fixes: SelfCheckData["fixes"] = [];
    if (isDirty) {
      const dirtySummary = dirtyCheck.stdout
        .trim()
        .split("\n")
        .slice(0, 10)
        .join(", ");
      const skipError =
        `workspace dirty (${dirtySummary}); auto-fix skipped to avoid ` +
        `staging unrelated files. Commit/clean and re-run.`;
      for (const f of toFix) {
        fixes.push({ id: f.id, ok: false, error: skipError });
      }
      try {
        await notify(
          "self_check",
          args.notify,
          `selfCheck: ${toFix.length} fix(es) SKIPPED — workspace dirty.\n${dirtySummary}`,
        );
      } catch {
        /* notify failure is recorded in step list; don't crash here */
      }
    } else {
      for (const f of toFix) {
        const ship = await shipViaClaude({
          prompt: [
            `Regression detected: ${f.id} (kind=${f.kind})`,
            `cmd: ${f.cmd}`,
            `expect: ${f.expect}`,
            `evidence: ${f.evidence}`,
            "",
            "Root-cause and fix. Do not just patch the test.",
          ].join("\n"),
          workspace: data.workspace,
          notify: args.notify,
          // [D-B2 D-7] No more force:true — if the prior fix left the tree
          // dirty (rare; shipViaClaude commits on success), the next loop
          // iteration's own pre-flight check inside shipViaClaude will
          // surface the dirty-tree error instead of silently staging the
          // residue.
        });
        fixes.push({
          id: f.id,
          ok: ship.ok,
          prUrl: ship.data?.prUrl,
          error: ship.error,
        });
      }
    }
    data.fixes = fixes;

    const fixesSummary = fixes
      .map((f) => (f.ok && f.prUrl ? `${f.id} → ${f.prUrl}` : `${f.id} ❌ ${f.error ?? ""}`))
      .join("\n");
    const escalationLine = escalated.length
      ? `\n⚠️ ESCALATING (no auto-fix this run): ${escalated.join(", ")}`
      : "";
    await notify(
      "self_check",
      args.notify,
      `❌ ${fails.length} fail / ${data.results.length} total\nFixes:\n${fixesSummary}${escalationLine}`,
    );

    const summary = {
      ts: new Date().toISOString(),
      passed: data.results.length - fails.length,
      failed: fails.length,
      escalated,
      fixes,
    };
    await fsp.writeFile(sinceMarkerPath, JSON.stringify(summary, null, 2));
    await fsp.writeFile(
      join(STATE_DIR, `${runId}.json`),
      JSON.stringify({ summary, plan: data.plan, results: data.results }, null, 2),
    );
    // Only report ok when every fix succeeded and nothing escalated.
    const allFixesOk = fixes.length > 0 && fixes.every((f) => f.ok);
    const cleared = escalated.length === 0 && allFixesOk;
    return finish(
      cleared,
      cleared
        ? undefined
        : `${fails.length} fail; ${fixes.filter((f) => !f.ok).length} fix-attempt(s) failed; ${escalated.length} escalated`,
    );
  } catch (err) {
    return finish(false, (err as Error).message);
  }

  function finish(ok: boolean, error?: string): FlowResult<SelfCheckData> {
    return {
      ok,
      startedAt,
      finishedAt: new Date().toISOString(),
      durationMs: Date.now() - start,
      steps,
      data,
      error,
    };
  }
}

export function selfCheckStateDir(): string {
  return STATE_DIR;
}

/**
 * Read the most-recent N self-check run JSONs and find test ids that have
 * failed at least `threshold` of those runs. Used by reverse-bisect to stop
 * looping fixes on the same broken test.
 */
async function detectRepeatedFails(
  candidateIds: string[],
  threshold: number,
): Promise<string[]> {
  if (candidateIds.length === 0) return [];
  let entries: string[];
  try {
    entries = (await fsp.readdir(STATE_DIR))
      .filter((f) => f.endsWith(".json") && f !== "last.json")
      .sort()
      .reverse()
      .slice(0, threshold);
  } catch {
    return [];
  }
  const counts = new Map<string, number>();
  for (const id of candidateIds) counts.set(id, 0);
  type RunFile = { results?: Array<{ id?: string; status?: string }> };
  // [D-18] Cap per-file size before parse so a pathological run JSON
  // (e.g. a self-check that produced 100k+ results) doesn't OOM the
  // dashboard. 16 MB is well above any realistic run output (results are
  // typically <1 KB each, dozens per run).
  const MAX_RUN_FILE_BYTES = 16 * 1024 * 1024;
  // Read all N run files in parallel; on a slow disk this is ~N× faster
  // than the previous sequential awaits, and the per-file parse is bounded.
  const parsedFiles = await Promise.all(
    entries.map(async (file): Promise<RunFile | null> => {
      try {
        const full = join(STATE_DIR, file);
        const st = await fsp.stat(full);
        if (st.size > MAX_RUN_FILE_BYTES) {
          console.warn(
            `[self-check] skipping oversized run file ${file} (${st.size} bytes > ${MAX_RUN_FILE_BYTES})`,
          );
          return null;
        }
        return JSON.parse(await fsp.readFile(full, "utf8")) as RunFile;
      } catch {
        return null;
      }
    }),
  );
  for (const parsed of parsedFiles) {
    if (!parsed) continue;
    for (const r of parsed.results ?? []) {
      if (r.status === "FAIL" && r.id && counts.has(r.id)) {
        counts.set(r.id, (counts.get(r.id) ?? 0) + 1);
      }
    }
  }
  const repeating: string[] = [];
  for (const [id, count] of counts) {
    if (count >= threshold) repeating.push(id);
  }
  return repeating;
}
