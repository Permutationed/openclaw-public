import { promises as fsp } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { env } from "@/lib/env";
import { atomicWrite } from "@/lib/file-lock";
import {
  notify,
  type FlowNotify,
  type FlowResult,
  type FlowStep,
} from "@/lib/flows/_base";

const execFileP = promisify(execFile);

// Canonical pages after the 12→8 consolidation. /actions and /sessions are
// now redirects; the equivalent content lives at `/` (ActionsBoard) and
// `/history?tab=transcripts` respectively.
const DEFAULT_PAGES = [
  "/",
  "/knowledge",
  "/history?tab=events",
  "/history?tab=transcripts",
  "/settings",
];
const BASELINE_DIR = join(
  env.HOME,
  ".openclaw",
  "dashboard",
  "screenshot-baselines",
);

export interface ScreenshotRegressionArgs {
  pages?: string[];
  baseUrl?: string;
  notify?: FlowNotify;
  /** Establish baselines on first run instead of comparing. */
  install?: boolean;
}

export interface ScreenshotRegressionData {
  pages: number;
  regressions: string[];
  newBaselines: string[];
}

export async function screenshotRegression(
  args: ScreenshotRegressionArgs,
): Promise<FlowResult<ScreenshotRegressionData>> {
  const startedAt = new Date().toISOString();
  const start = Date.now();
  const steps: FlowStep[] = [];
  const baseUrl = args.baseUrl ?? `http://127.0.0.1:${env.PORT}`;
  const pages = args.pages ?? DEFAULT_PAGES;
  const data: ScreenshotRegressionData = {
    pages: pages.length,
    regressions: [],
    newBaselines: [],
  };

  await fsp.mkdir(BASELINE_DIR, { recursive: true });

  for (const path of pages) {
    // Sanitize the slug so a page path like `/../../pwned` cannot escape
    // BASELINE_DIR via the resulting filename. Replace any
    // non [a-z0-9-_.] character with `_` (which also handles ?, =, & in
    // canonical /history?tab=… URLs cross-platform) and assert the resolved
    // path stays under BASELINE_DIR before any write.
    //
    // [D-21] Append a short stable hash of the original path so two pages
    // that collapse to the same `safeSlug` after sanitization (e.g. paths
    // differing only in `?` vs `&`) produce distinct baseline files.
    // Without the hash suffix, one page's baseline silently overwrote
    // the other and operators saw the regression for one masked.
    const pathHashSuffix = createHash("sha256")
      .update(path)
      .digest("hex")
      .slice(0, 8);
    const safeSlug =
      path
        .replace(/^\//, "")
        .replace(/[^a-zA-Z0-9._-]/g, "_")
        .slice(0, 192) || "home";
    const baseline = join(BASELINE_DIR, `${safeSlug}-${pathHashSuffix}.html.sha256`);
    if (!baseline.startsWith(BASELINE_DIR + "/") && baseline !== BASELINE_DIR) {
      steps.push({
        label: `reject unsafe path ${path}`,
        ok: false,
        ms: 0,
        error: `derived baseline path escapes baseline dir`,
      });
      continue;
    }
    try {
      const r = await fetch(`${baseUrl}${path}`, { cache: "no-store" });
      if (!r.ok) {
        steps.push({
          label: `fetch ${path}`,
          ok: false,
          ms: 0,
          error: `HTTP ${r.status}`,
        });
        continue;
      }
      const html = await r.text();
      // Strip volatile substrings for stable hashing; only mask hashes in framework contexts (URLs, data-*, buildId)
      // so real SHA hashes shown on the page (commit lists, audit ids) still surface as content changes.
      const stable = html
        .replace(/\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?\b/g, "T")
        // Hashed asset URLs: href/src=".../something.<32+hex>.js" etc.
        .replace(/(href|src)=("|')[^"']*?[a-f0-9]{32,}[^"']*\2/gi, '$1=$2H$2')
        // D-118: Next.js _next/static asset URLs carry shorter (8+) hex
        // chunk hashes that change every build. Mask any href/src referencing
        // _next/static so chunk-name churn doesn't trigger every-page alerts.
        .replace(/(href|src)=("|')\/?_next\/static\/[^"']*\2/gi, '$1=$2NEXT_STATIC$2')
        // Next.js / React-style data-* attributes carrying hash ids.
        .replace(/(data-[a-z-]+)=("|')[a-f0-9]{32,}\2/gi, '$1=$2H$2')
        // Inline build-id markers like __NEXT_DATA__ buildId fields.
        .replace(/("buildId"\s*:\s*")[a-f0-9]{32,}(")/gi, "$1H$2")
        // [D-20] React 19 / Next.js RSC payload ids change every render.
        // Without these rules every page comparison flags a regression.
        // Strip id attributes that look like rsc-... and per-render React
        // streaming markers ($L, $RC).
        .replace(/\bid=("|')rsc-[^"']+\1/gi, 'id=$1RSC$1')
        .replace(/\bid=("|')_R_[^"']+\1/gi, 'id=$1RID$1')
        .replace(/\$L="[^"]+"/g, '$L="L"')
        .replace(/\$RC=([\w_-]+)/g, "$RC=R");
      const hash = createHash("sha256").update(stable).digest("hex");

      if (args.install) {
        await atomicWrite(baseline, hash);
        data.newBaselines.push(path);
        steps.push({ label: `baseline ${path}`, ok: true, ms: 0 });
        continue;
      }

      let prior = "";
      try {
        prior = await fsp.readFile(baseline, "utf8");
      } catch {
        await atomicWrite(baseline, hash);
        data.newBaselines.push(path);
        steps.push({
          label: `seed baseline ${path}`,
          ok: true,
          ms: 0,
        });
        continue;
      }
      if (prior.trim() !== hash) {
        data.regressions.push(path);
        steps.push({
          label: `regression ${path}`,
          ok: false,
          ms: 0,
          detail: `expected ${prior.trim().slice(0, 8)} got ${hash.slice(0, 8)}`,
        });
      } else {
        steps.push({ label: `match ${path}`, ok: true, ms: 0 });
      }
    } catch (err) {
      steps.push({
        label: `fetch ${path}`,
        ok: false,
        ms: 0,
        error: (err as Error).message,
      });
    }
  }

  if (data.regressions.length > 0) {
    await notify(
      "screenshot_regression",
      args.notify,
      `${data.regressions.length} page regression(s): ${data.regressions.join(", ")}`,
    );
  } else if (args.install) {
    await notify(
      "screenshot_regression",
      args.notify,
      `Baselines installed for ${data.newBaselines.length} pages`,
    );
  }

  // Suppress unused warning when local screenshotting is added later.
  void execFileP;

  // Reflect actual outcome in `ok` so scheduler.lastRunOk doesn't lie when there are regressions/failed fetches.
  const failedSteps = steps.filter((s) => s.ok === false).length;
  const ok = data.regressions.length === 0 && failedSteps === 0;
  const error = ok
    ? undefined
    : data.regressions.length
      ? `${data.regressions.length} regression(s): ${data.regressions.join(", ")}`
      : `${failedSteps} step(s) failed`;
  return {
    ok,
    error,
    startedAt,
    finishedAt: new Date().toISOString(),
    durationMs: Date.now() - start,
    steps,
    data,
  };
}
