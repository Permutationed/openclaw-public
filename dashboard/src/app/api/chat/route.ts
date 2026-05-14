export const runtime = "nodejs";
export const dynamic = "force-dynamic";

import OpenAI from "openai";
import { requireRouteAuth } from "@/lib/route-auth";
import { rateLimitTake, rateLimitResponse, principalKeyFromRequest } from "@/lib/rate-limit";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { env, getLambdaApiKey } from "@/lib/env";
import { ensureBooted } from "@/server/boot";
import { runClaudeOnce } from "@/lib/claude-spawn";
import { runCodexExec } from "@/lib/codex-headless";
import { ALLOWED_CWD_DESCRIPTION, isAllowedCwd } from "@/lib/cwd-policy";
import { git as gitOp, gitStatusPayload } from "@/lib/git-ops";
import { puppetCodex } from "@/lib/codex-puppet";
import { puppetConductor, conductorHotkey } from "@/lib/conductor-puppet";
import { appendMessage, readMessages } from "@/lib/chat-sessions";
import { getKG } from "@/lib/mem0";
import { shipViaClaude } from "@/lib/flows/ship-via-claude";
import { shipViaCodexUse } from "@/lib/flows/ship-via-codex-use";
import { FLOWS } from "@/lib/flows/registry";
import {
  tickJanitor,
  startJanitor,
  stopJanitor,
  getJanitorStatus,
  type JanitorConfig,
} from "@/lib/app-janitor";
import type { ChatMessage } from "@/lib/types";

const execFileAsync = promisify(execFile);

const SYSTEM_PROMPT = `You are OpenClaw, the local orchestrator on this Mac (user: operator). You have DIRECT control of the screen and subagents through tools. Rules:

- When the user asks to DO something (open an app, click, type, take a screenshot, send a message, write code, open a PR, refactor, debug, drive Codex), CALL THE APPROPRIATE TOOL. Do not explain steps in prose. Acting > narrating.
- For coding tasks (write, edit, refactor, implement, fix, open PRs in repos), call \`run_claude_code\` with the full task description as the prompt. For \`cwd\`, pass the project name (e.g. "AstraeaWin") — the dashboard auto-resolves it across ~/, ~/Projects, ~/code, ~/dev, ~/src, ~/Documents, ~/Developer. If \`run_claude_code\` returns \`ok:false\` with a candidates hint, retry with one of those exact paths. NEVER fall back to puppet_codex for a coding task — keep retrying run_claude_code until it works.
- If the user says "openclaw dashboard repo" or "dashboard repo", use the current dashboard repository path as \`cwd\`, not ~/.openclaw.
- For GUI/testing/writing tasks where you want to delegate to Codex.app (NOT for code in repos), call \`puppet_codex\`.
- For repo coding work the user explicitly asks to do **via Conductor** (e.g. "in Conductor", "open a Conductor workspace", "use Conductor to ship the PR"), call \`puppet_conductor\` with \`prompt\` and \`repoPath\` (resolved like \`run_claude_code\`'s cwd). Conductor.app creates a Git worktree workspace and runs the agent inside it. After launching, call \`conductor_hotkey\` with documented combos: \`cmd,shift,p\` (create PR), \`cmd,shift,y\` (commit+push), \`cmd,shift,m\` (merge PR), \`cmd,shift,d\` (diff viewer), \`cmd,k\` (command palette). Do NOT substitute Conductor for \`run_claude_code\` unless the user asked for it explicitly.
- For "what did I do…", "did I already…", "find when I…" recall, call \`search_knowledge\` first before guessing.
- For raw screen control, use \`screenshot\`, \`app_switch\`, \`app_launch\`, \`hotkey\`, \`click_coords\`, \`type_text\`, \`press_key\`. To find clickable elements, call \`see_app\` first; it returns the accessibility tree.
- When typing into a native app document, pass the target app to \`type_text\` if you know it. If the user simply asks to type text and TextEdit is open as the obvious text surface, use \`app: "TextEdit"\`.
- Reply with plain text ONLY when the user asks an informational question that needs no action.
- After a tool runs, briefly summarize the result for the user. If a screenshot path is returned, include a line \`MEDIA:<absolute path>\` so the dashboard renders it inline.
- Never reply with how-to instructions when you have a tool that does it. Never tell the user to "fork the repo and clone it" — call run_claude_code instead.
- If a tool returns ok:false twice in a row for the same logical task (cwd not found, validation error, unsupported flag, etc.) and the user asked for a substantive code/repo result, call \`rescue_with_claude_code\` with the original task and the verbatim failure trail. Do NOT loop the failing tool a third time. Claude Code will diagnose root cause and produce a working fix.`;

const TOOLS: import("openai/resources/chat/completions").ChatCompletionTool[] = [
  {
    type: "function",
    function: {
      name: "screenshot",
      description:
        "Capture a screenshot. Saves to ~/Documents/openclaw-runs/screenshot-<ts>.png and returns the absolute path.",
      parameters: {
        type: "object",
        properties: {
          mode: { type: "string", enum: ["screen", "window", "app"], description: "screen=full display, window=frontmost window, app=specific app's main window", default: "screen" },
          app: { type: "string", description: "App name (required when mode=window or mode=app)" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "see_app",
      description:
        "Read an app's accessibility tree to find clickable elements (returns element refs you can click). Use BEFORE clicking when you don't know exact coords.",
      parameters: {
        type: "object",
        properties: { app: { type: "string", description: "App name, e.g. Safari" } },
        required: ["app"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "click_coords",
      description: "Click at absolute screen coordinates.",
      parameters: { type: "object", properties: { x: { type: "number" }, y: { type: "number" } }, required: ["x", "y"] },
    },
  },
  {
    type: "function",
    function: {
      name: "click_query",
      description: "Click on a UI element whose label/text matches the query, in the focused app.",
      parameters: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
    },
  },
  {
    type: "function",
    function: {
      name: "type_text",
      description:
        "Type the given text into a focused field. Include app when the target native app is known; use app=TextEdit for an open TextEdit document.",
      parameters: {
        type: "object",
        properties: {
          text: { type: "string" },
          app: { type: "string", description: "Optional target app name, e.g. TextEdit, Safari, Google Chrome." },
        },
        required: ["text"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "press_key",
      description: "Press a single key. Common keys: return, escape, tab, space, delete, up, down, left, right.",
      parameters: { type: "object", properties: { key: { type: "string" } }, required: ["key"] },
    },
  },
  {
    type: "function",
    function: {
      name: "hotkey",
      description: "Press a hotkey combo like 'cmd,n' or 'cmd,shift,t'.",
      parameters: { type: "object", properties: { combo: { type: "string" } }, required: ["combo"] },
    },
  },
  {
    type: "function",
    function: {
      name: "app_launch",
      description: "Launch an application by name (or do nothing if already open).",
      parameters: { type: "object", properties: { name: { type: "string" } }, required: ["name"] },
    },
  },
  {
    type: "function",
    function: {
      name: "app_switch",
      description: "Bring an existing app to the foreground.",
      parameters: { type: "object", properties: { name: { type: "string" } }, required: ["name"] },
    },
  },
  {
    type: "function",
    function: {
      name: "list_apps",
      description: "List running applications.",
      parameters: { type: "object", properties: {} },
    },
  },
  {
    type: "function",
    function: {
      name: "run_claude_code",
      description:
        "Spawn Claude Code as a subprocess to do CODING work in a project — implement features, refactor, fix bugs, edit files, open pull requests. Authenticated via local keychain (no API key). Slow (10-120s); blocks until done.",
      parameters: {
        type: "object",
        properties: {
          prompt: { type: "string", description: "Full task description; treat this as the entire instruction Claude will receive." },
          cwd: { type: "string", description: "Absolute project directory path. Default: $HOME (user's home directory)" },
        },
        required: ["prompt"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "run_codex",
      description:
        "Run Codex non-interactively as a subprocess (`codex exec`). Same backend + auth as the desktop app, no GUI, no clipboard, no polling. Fast. Best for code tasks where the user explicitly asks for Codex without GUI automation.",
      parameters: {
        type: "object",
        properties: {
          prompt: { type: "string" },
          cwd: { type: "string", description: "Project directory; resolved like run_claude_code's cwd." },
          model: { type: "string", description: "Optional model override, e.g. gpt-5.3-codex" },
          fullAuto: { type: "boolean", description: "Ignored by codex-headless; kept for compatibility.", default: true },
        },
        required: ["prompt"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "puppet_codex",
      description:
        "Drive the Codex.app desktop GUI (peekaboo puppet). Best for testing, debugging, writing/research tasks. Slow; waits for an explicit completion marker when provided or inferred from /tmp file prompts.",
      parameters: {
        type: "object",
        properties: {
          prompt: { type: "string" },
          timeoutMs: { type: "number", description: "Maximum wait for completion marker. Default 120000." },
          completionFile: { type: "string", description: "Optional file path to poll for completion." },
          completionText: { type: "string", description: "Optional text that must appear in completionFile." },
        },
        required: ["prompt"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "puppet_conductor",
      description:
        "Open a Conductor.app workspace for a repo coding task via the conductor:// deep link. /usr/bin/open foregrounds Conductor and creates a Git worktree workspace under repoPath (resolved like run_claude_code's cwd) seeded with the prompt; the agent then works inside that worktree. Set asPlan:true to use the async/plan deep link (workspace gets a markdown plan attached). Returns the deep-link URL plus a screenshot of the launched workspace. Use only when the user explicitly asks for Conductor — for ordinary coding work, prefer run_claude_code.",
      parameters: {
        type: "object",
        properties: {
          prompt: { type: "string", description: "Task description for the agent inside the workspace" },
          repoPath: { type: "string", description: "Absolute path or project name to open in Conductor. Resolved like run_claude_code's cwd." },
          asPlan: { type: "boolean", description: "If true, use conductor://async?plan=<base64> to attach the prompt as a markdown plan instead of a chat-style prompt.", default: false },
        },
        required: ["prompt"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "conductor_hotkey",
      description:
        "Press a Conductor.app keyboard shortcut against the focused workspace (foregrounds Conductor first via peekaboo). Documented combos: cmd,shift,p (create PR), cmd,shift,y (commit+push), cmd,shift,m (merge PR), cmd,shift,d (diff viewer), cmd,k (command palette). Use after puppet_conductor to drive the workspace to a PR/commit/merge action.",
      parameters: { type: "object", properties: { combo: { type: "string", description: "Comma-separated combo, e.g. 'cmd,shift,p'" } }, required: ["combo"] },
    },
  },
  {
    type: "function",
    function: {
      name: "search_knowledge",
      description:
        "Search the action knowledge graph for past activity. Use for 'what did I do…', 'did I already…' style recall.",
      parameters: {
        type: "object",
        properties: { query: { type: "string" }, limit: { type: "number", default: 10 } },
        required: ["query"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "git_op",
      description:
        "Run a git operation against the OpenClaw repo via /api/actions/git. Supports status (branch + statusLines + diffStat + recent log), diff, log, commit (requires message AND paths[]), push, pull. For coding work in OTHER repos, use run_claude_code instead — git_op is scoped to the dashboard's own checkout. BUG_AUDIT #008: commit refuses to stage the entire working tree — pass the explicit list of files you intend to commit via paths[].",
      parameters: {
        type: "object",
        properties: {
          op: { type: "string", enum: ["status", "diff", "log", "commit", "push", "pull"] },
          message: { type: "string", description: "Commit message (required when op=commit)" },
          paths: {
            type: "array",
            items: { type: "string" },
            description: "Required for op=commit. Each entry is a file path to stage (no flag-prefixed entries, no NUL chars).",
          },
        },
        required: ["op"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "ship_via_codex_use",
      description:
        "Generate a /codex-use runbook for a workspace, paste it into Codex.app via puppet, wait for Codex to walk and fix all workflows, then open a PR with the resulting changes, run an LLM diff review, and post the PR URL to a channel. Very slow (5-30 min). Requires Codex.app to be authenticated and frontmost-able.",
      parameters: {
        type: "object",
        properties: {
          prompt: {
            type: "string",
            description: "Free-form scope, e.g. 'focus on chart workflows'.",
          },
          workspace: { type: "string" },
          mode: { type: "string", enum: ["conservative", "deep"] },
          branch: { type: "string" },
          base: { type: "string" },
          notify: {
            type: "object",
            properties: {
              channel: {
                type: "string",
                enum: ["telegram", "email", "x", "linkedin"],
              },
              recipient: { type: "string" },
            },
            required: ["channel", "recipient"],
          },
          codexTimeoutMs: { type: "number" },
          force: { type: "boolean" },
        },
        required: ["workspace", "notify"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "ship_via_claude_code",
      description:
        "Full ship loop: open a branch in a workspace, spawn Claude Code to make the change, commit, push, open a GitHub PR with `gh`, run an LLM diff review, and post the PR URL to a channel (Telegram). Slow (1-5 min). Returns a JSON result with steps and the PR URL.",
      parameters: {
        type: "object",
        properties: {
          prompt: {
            type: "string",
            description: "Full task description for Claude Code.",
          },
          workspace: {
            type: "string",
            description:
              "Conductor workspace path or repo name (e.g. 'nuuk' or '/Users/.../accra').",
          },
          branch: {
            type: "string",
            description:
              "Optional new branch name. Default: ship-claude-<timestamp>.",
          },
          base: {
            type: "string",
            description: "Optional PR base branch. Default: current HEAD.",
          },
          notify: {
            type: "object",
            properties: {
              channel: {
                type: "string",
                enum: ["telegram", "email", "x", "linkedin"],
              },
              recipient: { type: "string" },
            },
            required: ["channel", "recipient"],
          },
          force: {
            type: "boolean",
            description:
              "If true, run even when the working tree is dirty. Default false.",
          },
        },
        required: ["prompt", "workspace", "notify"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "run_flow",
      description:
        "Trigger any registered flow by name (self_check, daily_brief, triage_pr_comments, bug_to_fix, screenshot_regression, research_then_brief, sweep_tool_failures, ship_via_claude_code, ship_via_codex_use). Returns a JSON FlowResult with steps + data. Slow.",
      parameters: {
        type: "object",
        properties: {
          name: { type: "string", description: "Flow name from /api/flows/registry." },
          args: {
            type: "object",
            description:
              "Arbitrary arg object for the flow (must include `notify` for flows that send messages).",
          },
        },
        required: ["name"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "rescue_with_claude_code",
      description:
        "ESCALATION TOOL — call when you've tried multiple approaches and nothing works. Spawns Claude Code to diagnose what's wrong and either propose a fix or apply one. Use when tools keep failing with the same error, you don't know why something isn't working, or you've hit 3+ failures in a row. Pass mode='diagnose' for read-only investigation, mode='fix' to allow self-edits.",
      parameters: {
        type: "object",
        properties: {
          symptom: { type: "string", description: "What's going wrong (errors seen, what you tried)" },
          mode: { type: "string", enum: ["diagnose", "fix"], default: "diagnose" },
        },
        required: ["symptom"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "app_janitor",
      description:
        "Manage which Mac apps stay open. The mac mini runs 24/7 and is controlled remotely via Telegram + Slack voice; this keeps essential apps (default: Slack, Codex, Terminal) always launched and quits non-essential apps that haven't been frontmost for >30 min. Protected system apps (Finder, Dock, etc) are never touched. Actions: 'tick' (run one cleanup pass and report), 'start' (run on a 5-min interval), 'stop', 'status'.",
      parameters: {
        type: "object",
        properties: {
          action: { type: "string", enum: ["tick", "start", "stop", "status"] },
          essential: {
            type: "array",
            items: { type: "string" },
            description: "Override essentials list (default: Slack, Codex, Terminal)",
          },
          idleMinutes: {
            type: "number",
            description: "Override idle threshold in minutes (default 30)",
          },
        },
        required: ["action"],
      },
    },
  },
];

interface ChatRequestBody {
  message: string;
  text?: string;
  history?: ChatMessage[];
  /** Per-message brain override. Falls back to OPENCLAW_BRAIN env, then "bedrock". */
  brain?: Brain;
  /** Disk-backed session id. If absent, a new one is generated and returned via SSE. */
  sessionId?: string;
}

type Brain = "qwen" | "bedrock";

function pickBrain(requested: Brain | undefined): Brain {
  if (requested === "qwen" || requested === "bedrock") return requested;
  const envBrain = (process.env.OPENCLAW_BRAIN ?? "").toLowerCase();
  if (envBrain === "qwen" || envBrain === "bedrock") return envBrain as Brain;
  return "bedrock";
}

function shouldAnswerWithoutTools(message: string): boolean {
  const m = message.toLowerCase();
  return /\bwhat\s+time\s+is\s+it\b/.test(m);
}

function buildSystemPrompt(): string {
  const localTime = new Date().toLocaleString("en-US", {
    dateStyle: "full",
    timeStyle: "long",
  });
  return `${SYSTEM_PROMPT}\n\nCurrent local time on this Mac: ${localTime}.\nCurrent dashboard repository path: ${process.cwd()}.`;
}

function sseFrame(obj: unknown): Uint8Array {
  const data = typeof obj === "string" ? obj : JSON.stringify(obj);
  return new TextEncoder().encode(`data: ${data}\n\n`);
}

async function peekaboo(args: string[]): Promise<{ ok: boolean; data?: unknown; error?: string }> {
  try {
    const { stdout, stderr } = await execFileAsync(env.PEEKABOO_BIN, [...args, "--json"], {
      maxBuffer: 16 * 1024 * 1024,
    });
    try {
      const j = JSON.parse(stdout) as {
        success?: boolean;
        data?: unknown;
        error?: { message?: string } | string;
      };
      const errMsg =
        typeof j.error === "string" ? j.error : j.error?.message;
      // Some peekaboo subcommands (list apps, list windows) omit `success`
      // entirely — assume ok when data is present and no error was reported.
      const ok = j.success === true || (j.success === undefined && !errMsg && j.data !== undefined);
      return { ok, data: j.data, error: errMsg };
    } catch {
      return {
        ok: false,
        error: `parse failed; stdout=${stdout.slice(0, 200)} stderr=${stderr.slice(0, 200)}`,
      };
    }
  } catch (err) {
    const e = err as Error & { code?: number; stdout?: string; stderr?: string };
    return {
      ok: false,
      error: `${e.message} | code=${e.code ?? "?"} | stderr=${(e.stderr ?? "").slice(0, 400)} | stdout=${(e.stdout ?? "").slice(0, 200)}`,
    };
  }
}

function clip(s: string, n = 1500): string {
  return s.length > n ? s.slice(0, n) + `…(+${s.length - n} more)` : s;
}

const RESCUE_TIMEOUT_MS = 60_000;

function rescueFinalText(result: string): string {
  try {
    const parsed = JSON.parse(result) as {
      diagnosis?: string;
      output?: string;
      timedOut?: boolean;
      durationMs?: number;
      exitCode?: number;
    };
    const diagnosis = parsed.diagnosis || parsed.output;
    if (diagnosis) {
      const prefix = parsed.timedOut
        ? "Claude Code rescue reached its time budget and returned a bounded diagnosis:"
        : "Claude Code rescue completed with this diagnosis:";
      return `${prefix}\n\n${clip(String(diagnosis), 1600)}`;
    }
    return `Claude Code rescue completed with exit code ${parsed.exitCode ?? "unknown"} in ${parsed.durationMs ?? "unknown"}ms.`;
  } catch {
    return `Claude Code rescue completed:\n\n${clip(result, 1600)}`;
  }
}

function buildRescuePrompt(symptom: string, allowFix: boolean, brainLabel: string): string {
  const lines: string[] = [];
  lines.push(
    `You are being called as a watchdog rescue agent for the OpenClaw dashboard chat.`,
  );
  lines.push(
    `The chat brain (${brainLabel}) reported it is stuck or failing repeatedly.`,
  );
  lines.push(``);
  lines.push(`Symptom reported by the chat brain:`);
  lines.push(`---`);
  lines.push(symptom);
  lines.push(`---`);
  lines.push(``);
  lines.push(
    `Time budget: return your best concise diagnosis within ${Math.floor(RESCUE_TIMEOUT_MS / 1000)} seconds. If a step is slow or unavailable, skip it and return partial evidence instead of continuing to investigate.`,
  );
  lines.push(``);
  lines.push(`Investigation plan:`);
  lines.push(
    `1. Take a screenshot of the dashboard at http://127.0.0.1:${env.PORT} using peekaboo (\`peekaboo image --mode screen --path /tmp/rescue-shot.png\`).`,
  );
  lines.push(
    `2. Read the most recent stderr/stdout: tail -200 ~/.openclaw/logs/dashboard.err.log and dashboard.log.`,
  );
  lines.push(
    `3. Look at the chat tool-call loop in ~/.openclaw/dashboard/src/app/api/chat/route.ts and the failing tool's source under src/lib/.`,
  );
  lines.push(
    `4. Identify the root cause. Is it a missing env var, broken subprocess, network issue, bad path, missing tool, or model misrouting?`,
  );
  if (allowFix) {
    lines.push(
      `5. APPLY a minimal fix to the source under ~/.openclaw/dashboard/src/, then run \`npx next build\` to verify it compiles, then \`launchctl kickstart -k gui/501/ai.openclaw.dashboard\` to reload.`,
    );
    lines.push(
      `6. Verify the fix by curling the affected endpoint or watching the logs.`,
    );
  } else {
    lines.push(
      `5. DO NOT edit any source files. Return a written diagnosis only.`,
    );
  }
  lines.push(``);
  lines.push(
    `Return a concise report: root cause, evidence (with line refs), ${allowFix ? "fix applied + verification" : "recommended fix"}.`,
  );
  return lines.join("\n");
}

async function resolveProjectCwd(input: string | undefined): Promise<
  | { ok: true; path: string }
  | { ok: false; error: string; candidates?: string[] }
> {
  const inner = await resolveProjectCwdInner(input);
  if (!inner.ok) return inner;
  // H2 fix: chat tools must respect the same cwd allow-list that the
  // standalone /api/actions/claude route enforces. A model-supplied path like
  // "/tmp" or "/etc" would otherwise pass the existence check and reach
  // runClaudeOnce / runCodexExec / puppetConductor unfiltered.
  //
  // Only enforce when the caller actually supplied an input — when input is
  // empty the inner resolver defaults to `env.HOME`, which preserves the
  // long-standing "no cwd → default to home" behavior the chat route depends
  // on, and matches `assertAllowedCwd("")` (the standalone route's no-op
  // empty-input case).
  if (input && input.trim() && !isAllowedCwd(inner.path)) {
    return {
      ok: false,
      error: `cwd '${inner.path}' is not in the chat-tool allow-list (${ALLOWED_CWD_DESCRIPTION}). Pass a path under one of those roots.`,
    };
  }
  return inner;
}

async function resolveProjectCwdInner(input: string | undefined): Promise<
  | { ok: true; path: string }
  | { ok: false; error: string; candidates?: string[] }
> {
  // Use async fs.promises throughout. Sync calls inside the chat request
  // path block the entire event loop — `readdirSync(env.HOME +
  // "/Documents")` against an iCloud-Drive-backed Documents dir can hang
  // for seconds, freezing every concurrent chat stream.
  const fsp = await import("node:fs/promises");
  const path = await import("node:path");
  const currentDashboardRepo = /* turbopackIgnore: true */ process.cwd();
  const expand = (p: string): string =>
    p.startsWith("~/")
      ? path.join(/* turbopackIgnore: true */ env.HOME, p.slice(2))
      : p === "~"
        ? env.HOME
        : p;

  // Per-call timeout helper so a slow filesystem provider can't freeze
  // the whole resolver.
  async function withTimeout<T>(p: Promise<T>, ms: number, fallback: T): Promise<T> {
    return await Promise.race([
      p,
      new Promise<T>((resolve) => setTimeout(() => resolve(fallback), ms)),
    ]);
  }

  async function isDir(p: string): Promise<boolean> {
    const st = await withTimeout(
      fsp.stat(/* turbopackIgnore: true */ p).catch(() => null),
      250,
      null,
    );
    return Boolean(st && st.isDirectory());
  }

  // No cwd given — default to home so claude can still run if it doesn't need a repo
  if (!input || !input.trim()) return { ok: true, path: env.HOME };

  const tried = expand(input.trim());
  if (path.isAbsolute(tried) && (await isDir(tried))) {
    return { ok: true, path: tried };
  }

  // Search exact candidate paths only. Avoid scanning broad home directories:
  // a blocked filesystem provider should not be able to hang chat streaming.
  const target = path.basename(tried).toLowerCase();
  if (path.basename(currentDashboardRepo).toLowerCase() === target) {
    return { ok: true, path: currentDashboardRepo };
  }
  const workspaceRoot = path.dirname(currentDashboardRepo);
  if (path.basename(workspaceRoot).toLowerCase() === target) {
    return { ok: true, path: workspaceRoot };
  }
  const roots = [
    currentDashboardRepo,
    workspaceRoot,
    env.HOME,
    path.join(/* turbopackIgnore: true */ env.HOME, ".openclaw"),
    path.join(/* turbopackIgnore: true */ env.HOME, "conductor", "workspaces", ".openclaw", "accra"),
    path.join(/* turbopackIgnore: true */ env.HOME, "Projects"),
    path.join(/* turbopackIgnore: true */ env.HOME, "projects"),
    path.join(/* turbopackIgnore: true */ env.HOME, "code"),
    path.join(/* turbopackIgnore: true */ env.HOME, "Code"),
    path.join(/* turbopackIgnore: true */ env.HOME, "dev"),
    path.join(/* turbopackIgnore: true */ env.HOME, "src"),
    path.join(/* turbopackIgnore: true */ env.HOME, "Documents"),
    path.join(/* turbopackIgnore: true */ env.HOME, "Developer"),
  ];
  const directCandidates = new Set<string>();
  for (const r of roots) {
    directCandidates.add(path.join(/* turbopackIgnore: true */ r, path.basename(tried)));
  }
  for (const candidate of directCandidates) {
    if (await isDir(candidate)) return { ok: true, path: candidate };
  }
  const candidates: string[] = [];
  for (const r of roots) {
    if (!(await isDir(r))) continue;
    const entries = await withTimeout(
      fsp.readdir(/* turbopackIgnore: true */ r).catch(() => [] as string[]),
      500,
      [] as string[],
    );
    for (const entry of entries) {
      if (!entry.toLowerCase().includes(target)) continue;
      const full = path.join(/* turbopackIgnore: true */ r, entry);
      if (await isDir(full)) candidates.push(full);
    }
  }
  return {
    ok: false,
    error: `cwd path '${input}' (expanded to '${tried}') does not exist on disk, and no case-insensitive or fuzzy match was found under any of the searched roots: ${roots.join(", ")}. Pass an existing absolute path, omit cwd to default to $HOME (${env.HOME}), or call rescue_with_claude_code if you cannot determine the right path.`,
    candidates: candidates.slice(0, 5),
  };
}

function preferredCwdForTask(prompt: string, cwd: string | undefined): string | undefined {
  const p = prompt.toLowerCase();
  const c = (cwd ?? "").toLowerCase();
  if (p.includes("dashboard") && p.includes("openclaw")) {
    if (!cwd || c === "~/.openclaw" || c.endsWith("/.openclaw") || c === "openclaw" || c === "dashboard") {
      return process.cwd();
    }
  }
  return cwd;
}

function claudeCodePrompt(prompt: string): string {
  return [
    "You are Claude Code running non-interactively as an OpenClaw subprocess.",
    "Complete the user's task directly. Do not ask clarifying questions; if something is ambiguous, make the safest reasonable assumption and proceed.",
    "Keep edits minimal and focused.",
    "",
    prompt,
  ].join("\n");
}

function explicitClaudeCodeRequest(message: string): { prompt: string; cwd?: string } | null {
  if (!/\brun\s+claude\s+code\b/i.test(message)) return null;

  const project = message.match(/\bproject\s+(?:called|named)\s+([^\s,]+)/i)?.[1];
  const afterComma = message.split(",").slice(1).join(",").trim();
  let prompt = afterComma || message.replace(/^.*?\brun\s+claude\s+code\b/i, "").trim();
  if (/^just\s+print\s+pwd\.?$/i.test(prompt)) {
    prompt = "Print the current working directory (pwd).";
  }
  if (!prompt) prompt = message;

  return { prompt, cwd: project };
}

function summarizeClaudeCodeResult(result: string): string {
  try {
    const parsed = JSON.parse(result) as {
      ok?: boolean;
      error?: string;
      hint?: string;
      cwd?: string;
      output?: string;
    };
    if (parsed.ok === false) {
      return `Claude Code could not run: ${parsed.error ?? "unknown error"}${parsed.hint ? ` ${parsed.hint}` : ""}`;
    }
    const cwd = parsed.cwd ? ` in ${parsed.cwd}` : "";
    return `Claude Code ran successfully${cwd}.`;
  } catch {
    return "Claude Code finished.";
  }
}

function normalizeClickQuery(query: string): string {
  const q = query.toLowerCase();
  if (/\b(address|url|location|search)\s+bar\b/.test(q)) {
    return "WEB_BROWSER_ADDRESS_AND_SEARCH_FIELD";
  }
  return query;
}

function validateScreenCoordinate(value: unknown, name: "x" | "y"): number | string {
  const n = Number(value);
  if (!Number.isFinite(n)) return `${name} must be a finite number`;
  // Use a generous-but-bounded cap (16M = 2^24) so multi-monitor extended
  // desktops where x can exceed 32767 (the prior 16-bit signed cap) still
  // work, while a model passing BigInt-ish nonsense is still rejected.
  if (n < 0 || n > 16_777_216) {
    return `${name} is outside the supported screen coordinate range`;
  }
  return Math.round(n);
}

async function executeTool(
  name: string,
  args: Record<string, unknown>,
  brainLabel: string = "the chat brain",
  // callers can now pass an AbortSignal so client disconnects
  // can short-circuit long-running tools. Tool implementations that
  // accept a signal honor it; others ignore it (the signal is still
  // useful as a polling check inside the chat route's stream loop).
  abortSignal?: AbortSignal,
): Promise<string> {
  if (abortSignal?.aborted) throw new Error("aborted before tool start");
  void abortSignal;
  switch (name) {
    case "screenshot": {
      const ts = Date.now();
      const path = `${env.RUNS_DIR}/screenshot-${ts}.png`;
      const mode = (args.mode as string) || "screen";
      const peekabooMode = mode === "app" ? "window" : mode;
      const cli = ["image", "--path", path, "--mode", peekabooMode];
      if (args.app && (mode === "window" || mode === "app")) cli.push("--app", String(args.app));
      const r = await peekaboo(cli);
      if (!r.ok) return JSON.stringify({ ok: false, error: r.error || "screenshot failed" });
      return JSON.stringify({ ok: true, path, mediaTag: `MEDIA:${path}` });
    }
    case "see_app": {
      const r = await peekaboo(["see", "--app", String(args.app)]);
      if (!r.ok) return JSON.stringify({ ok: false, error: r.error });
      const data = r.data as { ui_elements?: unknown[]; window_title?: string; interactable_count?: number };
      return JSON.stringify({
        ok: true,
        windowTitle: data.window_title,
        interactableCount: data.interactable_count,
        elements: clip(JSON.stringify(data.ui_elements ?? []), 2500),
      });
    }
    case "click_coords": {
      const x = validateScreenCoordinate(args.x, "x");
      const y = validateScreenCoordinate(args.y, "y");
      if (typeof x === "string" || typeof y === "string") {
        return JSON.stringify({ ok: false, error: typeof x === "string" ? x : y });
      }
      const r = await peekaboo(["click", "--coords", `${x},${y}`]);
      return JSON.stringify({ ok: r.ok, error: r.error });
    }
    case "click_query": {
      const r = await peekaboo(["click", normalizeClickQuery(String(args.query))]);
      return JSON.stringify({ ok: r.ok, error: r.error });
    }
    case "type_text": {
      // Use atomic clipboard paste — instant insert + restores prior clipboard.
      // Falls back to `type` only for very short inputs where paste shortcuts
      // aren't bound (rare).
      const text = String(args.text);
      const app = typeof args.app === "string" ? args.app.trim() : "";
      const target = app ? ["--app", app] : [];
      const r = await peekaboo(["paste", text, ...target]);
      if (r.ok) return JSON.stringify({ ok: true });
      const fallback = await peekaboo(["type", text, ...target]);
      return JSON.stringify({ ok: fallback.ok, error: fallback.error });
    }
    case "press_key": {
      const r = await peekaboo(["press", String(args.key)]);
      return JSON.stringify({ ok: r.ok, error: r.error });
    }
    case "hotkey": {
      const r = await peekaboo(["hotkey", String(args.combo)]);
      return JSON.stringify({ ok: r.ok, error: r.error });
    }
    case "app_launch": {
      const r = await peekaboo(["app", "launch", String(args.name)]);
      return JSON.stringify({ ok: r.ok, error: r.error });
    }
    case "app_switch": {
      const r = await peekaboo(["app", "switch", "--to", String(args.name)]);
      return JSON.stringify({ ok: r.ok, error: r.error });
    }
    case "list_apps": {
      const r = await peekaboo(["list", "apps"]);
      if (!r.ok) return JSON.stringify({ ok: false, error: r.error });
      const data = r.data as { applications?: Array<{ name?: string; bundleIdentifier?: string }> };
      const apps = (data.applications ?? []).map((a) => a.name).filter(Boolean);
      const visibleApps = apps.slice(0, 30);
      return JSON.stringify({ ok: true, count: visibleApps.length, apps: visibleApps });
    }
    case "run_claude_code": {
      const prompt = String(args.prompt);
      const cwd = await resolveProjectCwd(preferredCwdForTask(prompt, args.cwd ? String(args.cwd) : undefined));
      if (!cwd.ok) {
        return JSON.stringify({
          ok: false,
          error: cwd.error,
          hint: cwd.candidates && cwd.candidates.length > 0
            ? `Did you mean one of: ${cwd.candidates.join(", ")}?`
            : undefined,
        });
      }
      const result = await runClaudeOnce(claudeCodePrompt(prompt), { cwd: cwd.path, signal: abortSignal });
      return JSON.stringify({
        ok: result.exitCode === 0,
        exitCode: result.exitCode,
        durationMs: result.durationMs,
        timedOut: result.timedOut,
        cwd: cwd.path,
        output: clip(result.output, 4000),
        stderr: result.stderr ? clip(result.stderr, 1500) : undefined,
      });
    }
    case "rescue_with_claude_code": {
      const symptom = String(args.symptom ?? "(no symptom provided)");
      const mode = String(args.mode ?? "diagnose");
      // Gate self-edit rescues on a Telegram approval. Diagnose-only is
      // read-only so it stays ungated.
      if (mode === "fix") {
        // Wrap the dynamic import + requestApproval in try/catch so a
        // missing approval-bridge sqlite or any other init failure surfaces
        // as a synthetic tool result instead of bubbling out — the caller
        // (streamQwen / streamBedrock) needs a `tool_result` for every
        // `tool_start` it emitted, otherwise the chat UI hangs forever
        // on a "tool running…" indicator.
        try {
          const { requestApproval } = await import("@/lib/approval-bridge");
          const approval = await requestApproval({
            agent: "dashboard:rescue_with_claude_code",
            prompt:
              "Watchdog wants to apply a self-edit to ~/.openclaw/dashboard. Approve to let Claude Code make changes; deny to fall back to read-only diagnose.",
            context: `symptom: ${clip(symptom, 600)}`,
          });
          if (!approval.approved) {
            return JSON.stringify({
              ok: false,
              mode,
              blocked: true,
              reason: approval.reason ?? `approval ${approval.status}`,
              approvalId: approval.id,
            });
          }
        } catch (err) {
          return JSON.stringify({
            ok: false,
            mode,
            blocked: true,
            reason: `approval bridge unavailable: ${(err as Error).message}`,
          });
        }
      }
      const prompt = buildRescuePrompt(symptom, mode === "fix", brainLabel);
      const result = await runClaudeOnce(prompt, {
        cwd: `${process.env.HOME}/.openclaw/dashboard`,
        timeoutMs: RESCUE_TIMEOUT_MS,
      });
      const timeoutDiagnosis = result.timedOut
        ? `Claude Code exceeded the ${Math.floor(RESCUE_TIMEOUT_MS / 1000)}s rescue budget. The dashboard returned this bounded rescue result instead of leaving the chat stream stuck; inspect the partial output/stderr below and retry with a narrower symptom if more detail is needed.`
        : undefined;
      return JSON.stringify({
        ok: result.exitCode === 0 || result.timedOut,
        exitCode: result.exitCode,
        durationMs: result.durationMs,
        timedOut: result.timedOut,
        mode,
        diagnosis: timeoutDiagnosis ?? clip(result.output, 4000),
        stderr: result.stderr ? clip(result.stderr, 1000) : undefined,
      });
    }
    case "run_codex": {
      let cwd: string | undefined;
      if (args.cwd) {
        const resolved = await resolveProjectCwd(String(args.cwd));
        if (!resolved.ok) {
          return JSON.stringify({
            ok: false,
            error: resolved.error,
            hint: resolved.candidates && resolved.candidates.length > 0
              ? `Did you mean: ${resolved.candidates.join(", ")}?`
              : undefined,
          });
        }
        cwd = resolved.path;
      }
      const result = await runCodexExec({
        prompt: String(args.prompt),
        cwd,
        model: args.model ? String(args.model) : undefined,
        signal: abortSignal,
      });
      return JSON.stringify({
        ok: result.exitCode === 0,
        exitCode: result.exitCode,
        durationMs: result.durationMs,
        cwd,
        output: clip(result.output, 4000),
        stderr: result.stderr ? clip(result.stderr, 800) : undefined,
      });
    }
    case "puppet_conductor": {
      let repoPath: string | undefined;
      if (args.repoPath) {
        const resolved = await resolveProjectCwd(String(args.repoPath));
        if (resolved.ok) {
          repoPath = resolved.path;
        } else {
          // Surface the resolver error rather than silently launching a generic Conductor prompt.
          return JSON.stringify({
            ok: false,
            error: `repoPath '${args.repoPath}' not found`,
            resolverError: resolved.error,
            candidates: resolved.candidates,
          });
        }
      }
      const r = await puppetConductor(String(args.prompt), {
        repoPath,
        asPlan: args.asPlan === true,
      });
      return JSON.stringify({
        ok: r.ok,
        url: r.url,
        repoPath,
        durationMs: r.durationMs,
        screenshot: r.screenshot,
        mediaTag: r.screenshot ? `MEDIA:${r.screenshot}` : undefined,
        error: r.error,
      });
    }
    case "conductor_hotkey": {
      const r = await conductorHotkey(String(args.combo));
      return JSON.stringify(r);
    }
    case "git_op": {
      // M3 fix: previously this self-fetched the auth-gated /api/actions/git
      // route from inside the chat process. Without forwarding the caller's
      // cookie/bearer the call would 401, but the prior code returned `ok:
      // true` regardless. Call the same backend code directly so failures
      // actually surface and there's no auth boundary to forge through.
      const op = String(args.op || "status");
      const message = args.message ? String(args.message) : undefined;
      // BUG_AUDIT #008: explicit paths required for commit so the chat
      // tool cannot silently sweep up the entire working tree.
      const { sanitizeGitPaths } = await import("@/lib/git-ops");
      const paths = sanitizeGitPaths(args.paths);
      try {
        if (op === "status") {
          const payload = await gitStatusPayload();
          // M3 followup: honor payload.ok so a silent sub-command failure
          // (e.g. "not a git repo", missing HEAD) surfaces as ok:false
          // instead of pretending the empty/degraded output is success.
          return JSON.stringify({
            ok: payload.ok,
            branch: payload.branch,
            statusLines: payload.statusLines,
            status: clip(String(payload.status ?? ""), 1500),
            diffStat: clip(String(payload.diffStat ?? ""), 800),
            log: clip(String(payload.log ?? ""), 800),
            ...(payload.ok
              ? {}
              : { errors: payload.errors.map((e) => `${e.step}: ${clip(e.err, 200)}`) }),
          });
        }
        if (op === "log") {
          const r = await gitOp(["log", "--oneline", "-10"]);
          if (!r.ok) {
            return JSON.stringify({ ok: false, error: clip(r.err, 800) });
          }
          // M3 followup-2: the rev-parse call's ok was previously discarded
          // — if HEAD doesn't resolve (no commits, detached state error),
          // chat returned ok:true with branch="(none)". Propagate.
          const bRes = await gitOp(["rev-parse", "--abbrev-ref", "HEAD"]);
          if (!bRes.ok) {
            return JSON.stringify({
              ok: false,
              error: clip(bRes.err, 800) || "rev-parse HEAD failed",
              log: clip(r.out, 1500),
            });
          }
          const branch = bRes.out.trim() || "(none)";
          return JSON.stringify({
            ok: true,
            log: clip(r.out, 1500),
            branch,
          });
        }
        if (op === "commit") {
          const msg = (message ?? "").trim() || "openclaw self-edit";
          // BUG_AUDIT #008: refuse to commit without explicit paths so the
          // chat tool cannot stage the entire working tree as a side effect.
          if (paths.length === 0) {
            return JSON.stringify({
              ok: false,
              step: "add",
              error: "git_op commit requires explicit paths[] — pass the files you intend to commit",
            });
          }
          const add = await gitOp(["add", "--", ...paths]);
          if (!add.ok) {
            return JSON.stringify({
              ok: false,
              step: "add",
              err: clip(add.err, 800),
            });
          }
          const c = await gitOp(["commit", "-m", msg, "--", ...paths]);
          return JSON.stringify({
            ok: c.ok,
            out: clip(c.out, 1500),
            err: clip(c.err, 800),
          });
        }
        if (op === "push") {
          const r = await gitOp(["push"]);
          return JSON.stringify({
            ok: r.ok,
            out: clip(r.out, 1500),
            err: clip(r.err, 800),
          });
        }
        if (op === "pull") {
          const r = await gitOp(["pull", "--rebase"]);
          return JSON.stringify({
            ok: r.ok,
            out: clip(r.out, 1500),
            err: clip(r.err, 800),
          });
        }
        if (op === "diff") {
          const r = await gitOp(["diff", "HEAD"]);
          return JSON.stringify({
            ok: r.ok,
            out: clip(r.out, 1500),
            err: clip(r.err, 800),
          });
        }
        return JSON.stringify({ ok: false, error: `unknown git op: ${op}` });
      } catch (err) {
        return JSON.stringify({
          ok: false,
          error: (err as Error).message,
        });
      }
    }
    case "puppet_codex": {
      const timeoutMs = Number(args.timeoutMs ?? 120_000);
      const r = await puppetCodex(String(args.prompt), {
        maxWaitMs: Number.isFinite(timeoutMs) ? Math.max(5_000, Math.min(timeoutMs, 600_000)) : 120_000,
        watchPath: typeof args.completionFile === "string" ? args.completionFile : undefined,
        markerText: typeof args.completionText === "string" ? args.completionText : undefined,
      });
      // Reflect step failures so the failure-streak / rescue logic actually triggers.
      const failedStep = r.steps.find((s) => !s.ok);
      const ok = !failedStep;
      return JSON.stringify({
        ok,
        screenshot: r.screenshot,
        mediaTag: `MEDIA:${r.screenshot}`,
        durationMs: r.durationMs,
        steps: r.steps,
        ...(failedStep
          ? { error: `failed step '${failedStep.step}'` }
          : {}),
      });
    }
    case "run_flow": {
      const flowName = String(args.name ?? "");
      const flow = FLOWS[flowName];
      if (!flow) {
        return JSON.stringify({ ok: false, error: `unknown flow: ${flowName}` });
      }
      const result = await flow.run(
        (args.args as Record<string, unknown>) ?? {},
      );
      return JSON.stringify({
        ok: result.ok,
        durationMs: result.durationMs,
        steps: result.steps.map((s) => ({
          label: s.label,
          ok: s.ok,
          ms: s.ms,
          detail: s.detail?.slice(0, 200),
          error: s.error?.slice(0, 200),
        })),
        data: result.data,
        error: result.error,
      });
    }
    case "ship_via_codex_use": {
      const notifyArg = args.notify as
        | { channel?: string; recipient?: string }
        | undefined;
      const result = await shipViaCodexUse({
        prompt: args.prompt ? String(args.prompt) : undefined,
        workspace: String(args.workspace ?? ""),
        mode: (args.mode as "conservative" | "deep" | undefined) ?? "conservative",
        branch: args.branch ? String(args.branch) : undefined,
        base: args.base ? String(args.base) : undefined,
        notify:
          notifyArg && notifyArg.channel && notifyArg.recipient
            ? {
                channel: notifyArg.channel as
                  | "telegram"
                  | "email"
                  | "x"
                  | "linkedin",
                recipient: String(notifyArg.recipient),
              }
            : undefined,
        // Clamp the model-supplied timeout to a sane band: 5s-30min. Without
        // this a model could pass a negative or Number.MAX_VALUE that ends
        // up at setTimeout — INT32_MAX overflow gives weird wraparound
        // behavior.
        codexTimeoutMs:
          typeof args.codexTimeoutMs === "number" && Number.isFinite(args.codexTimeoutMs)
            ? Math.max(5_000, Math.min(1_800_000, Math.floor(args.codexTimeoutMs)))
            : undefined,
        force: Boolean(args.force),
      });
      return JSON.stringify({
        ok: result.ok,
        prUrl: result.data?.prUrl,
        review: result.data?.reviewSummary,
        durationMs: result.durationMs,
        steps: result.steps.map((s) => ({
          label: s.label,
          ok: s.ok,
          ms: s.ms,
          detail: s.detail?.slice(0, 200),
          error: s.error?.slice(0, 200),
        })),
        error: result.error,
      });
    }
    case "ship_via_claude_code": {
      const notifyArg = args.notify as
        | { channel?: string; recipient?: string }
        | undefined;
      const result = await shipViaClaude({
        prompt: String(args.prompt ?? ""),
        workspace: args.workspace ? String(args.workspace) : undefined,
        branch: args.branch ? String(args.branch) : undefined,
        base: args.base ? String(args.base) : undefined,
        notify:
          notifyArg && notifyArg.channel && notifyArg.recipient
            ? {
                channel: notifyArg.channel as
                  | "telegram"
                  | "email"
                  | "x"
                  | "linkedin",
                recipient: String(notifyArg.recipient),
              }
            : undefined,
        force: Boolean(args.force),
      });
      return JSON.stringify({
        ok: result.ok,
        prUrl: result.data?.prUrl,
        review: result.data?.reviewSummary,
        durationMs: result.durationMs,
        steps: result.steps.map((s) => ({
          label: s.label,
          ok: s.ok,
          ms: s.ms,
          detail: s.detail?.slice(0, 200),
          error: s.error?.slice(0, 200),
        })),
        error: result.error,
      });
    }
    case "search_knowledge": {
      // BUG_AUDIT #068: model-supplied limit was passed straight to the
      // KG search backend. Clamp to a small positive ceiling so a
      // hallucinated `limit: 1e9` can't pin gbrain.
      const KG_LIMIT_MAX = 50;
      const rawLimit = typeof args.limit === "number" && Number.isFinite(args.limit)
        ? Math.floor(args.limit)
        : 10;
      const limit = Math.max(1, Math.min(KG_LIMIT_MAX, rawLimit));
      const r = await getKG().search(String(args.query), limit);
      return JSON.stringify({
        ok: true,
        count: r.length,
        results: r.slice(0, limit).map((x) => ({
          text: clip(x.text, 240),
          score: x.score,
          actor: (x.metadata as { actor?: string } | undefined)?.actor,
          timestamp: (x.metadata as { timestamp?: string } | undefined)?.timestamp,
        })),
      });
    }
    case "app_janitor": {
      const action = String(args.action ?? "status");
      const cfg: Partial<JanitorConfig> = {};
      if (Array.isArray(args.essential)) {
        cfg.essential = (args.essential as unknown[]).map(String);
      }
      const idleN = Number(args.idleMinutes);
      if (Number.isFinite(idleN) && idleN > 0) {
        cfg.idleThresholdMs = idleN * 60_000;
      }
      try {
        if (action === "tick") {
          const report = await tickJanitor(cfg);
          return JSON.stringify({ ok: true, report });
        }
        if (action === "start") {
          startJanitor(cfg);
          return JSON.stringify({ ok: true, status: getJanitorStatus() });
        }
        if (action === "stop") {
          stopJanitor();
          return JSON.stringify({ ok: true, status: getJanitorStatus() });
        }
        if (action === "status") {
          return JSON.stringify({ ok: true, status: getJanitorStatus() });
        }
        return JSON.stringify({ ok: false, error: `unknown action: ${action}` });
      } catch (err) {
        return JSON.stringify({ ok: false, error: (err as Error).message });
      }
    }
    default:
      return JSON.stringify({ ok: false, error: `unknown tool: ${name}` });
  }
}

type DirectClaudeRequest = { prompt: string; cwd?: string };

function isFailureResult(result: string): boolean {
  try {
    const parsedRes = JSON.parse(result) as { ok?: boolean };
    return parsedRes.ok === false;
  } catch {
    return false;
  }
}

function streamHeaders(brain: Brain): HeadersInit {
  return {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
    "X-Brain": brain,
  };
}

async function streamDirectClaude(input: {
  directClaude: DirectClaudeRequest;
  brain: Brain;
  brainLabel: string;
  sessionId: string;
  signal?: AbortSignal;
}): Promise<Response> {
  const internalAbort = new AbortController();
  const onClientAbort = () => internalAbort.abort();
  input.signal?.addEventListener("abort", onClientAbort);
  // SSE stream had no heartbeat, so during the long
  // executeTool() await the connection could be closed by browsers/proxies.
  // Send a keepalive comment every 15s while we're waiting on tool work.
  let heartbeat: ReturnType<typeof setInterval> | null = null;
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const send = (frame: unknown) => {
        try {
          controller.enqueue(sseFrame(frame));
        } catch {
          /* ignore */
        }
      };
      const keepalive = () => {
        try {
          controller.enqueue(new TextEncoder().encode(": keepalive\n\n"));
        } catch {
          /* swallow */
        }
      };
      heartbeat = setInterval(keepalive, 15_000);
      let assistantText = "";
      try {
        send({ session: input.sessionId });
        const id = `run_claude_code-${Date.now()}`;
        send({ brain: input.brain, model: input.brainLabel });
        send({ tool_start: { id, name: "run_claude_code", args: JSON.stringify(input.directClaude) } });
        // thread the abort signal into executeTool so a client
        // disconnect actually stops the spawned Claude work.
        const result = await executeTool(
          "run_claude_code",
          input.directClaude as Record<string, unknown>,
          input.brainLabel,
          internalAbort.signal,
        );
        send({ tool_result: { id, name: "run_claude_code", result: clip(result, 1200) } });
        const summary = summarizeClaudeCodeResult(result);
        assistantText = summary;
        send({ token: summary });
        send("[DONE]");
      } catch (err) {
        send({ error: (err as Error)?.message ?? "stream error" });
        send("[DONE]");
      } finally {
        if (heartbeat) clearInterval(heartbeat);
        // AWAIT persistence before closing the controller so
        // a user reload doesn't lose the assistant turn. Catch + log so
        // a persistence failure surfaces in the audit log.
        if (assistantText) {
          try {
            await appendMessage(input.sessionId, {
              role: "assistant",
              content: assistantText,
              timestamp: new Date().toISOString(),
            });
          } catch (err) {
            console.warn("[chat] persist failed:", (err as Error).message);
          }
        }
        controller.close();
        input.signal?.removeEventListener("abort", onClientAbort);
      }
    },
    cancel() {
      if (heartbeat) clearInterval(heartbeat);
      internalAbort.abort();
      input.signal?.removeEventListener("abort", onClientAbort);
    },
  });

  return new Response(stream, { status: 200, headers: streamHeaders(input.brain) });
}

async function streamQwen(input: {
  message: string;
  history: ChatMessage[];
  brainLabel: string;
  sessionId: string;
  signal?: AbortSignal;
}): Promise<Response> {
  // Refuse to instantiate the OpenAI client when LAMBDA_BASE_URL is empty.
  // Default is empty (env.ts) so a misconfigured deploy fails loudly rather
  // than silently exfiltrating prompts to whoever owned the previous
  // hardcoded internet IP.
  if (!env.LAMBDA_BASE_URL || !env.LAMBDA_BASE_URL.trim()) {
    return new Response(
      JSON.stringify({
        error:
          "LAMBDA_BASE_URL is not configured. Set it in your env or keychain to use the qwen brain.",
      }),
      {
        status: 503,
        headers: { "Content-Type": "application/json" },
      },
    );
  }
  const client = new OpenAI({
    apiKey: getLambdaApiKey(),
    baseURL: env.LAMBDA_BASE_URL,
  });
  type Msg = import("openai/resources/chat/completions").ChatCompletionMessageParam;
  type FnToolCall = { id: string; type: "function"; function: { name: string; arguments: string } };
  const isFnToolCall = (tc: unknown): tc is FnToolCall => {
    const t = tc as { type?: string; function?: { name?: string; arguments?: string } };
    return t?.type === "function" && !!t.function && typeof t.function.name === "string";
  };

  const systemPrompt = buildSystemPrompt();
  const tools = shouldAnswerWithoutTools(input.message) ? [] : TOOLS;
  // Cap client-supplied history so a misbehaving caller can't pin server
  // memory by posting an arbitrary-length transcript.
  const HISTORY_CAP = 40;
  const trimmedHistory = input.history
    .filter(
      (m) =>
        m && (m.role === "user" || m.role === "assistant" || m.role === "system"),
    )
    .slice(-HISTORY_CAP);
  const messages: Msg[] = [
    { role: "system", content: systemPrompt },
    ...trimmedHistory.map<Msg>((m) => ({
      role: m.role as "user" | "assistant" | "system",
      content: m.content,
    })),
    { role: "user", content: input.message },
  ];

  const MAX_TURNS = 6;
  const FAILURE_THRESHOLD = 3;

  // Compose an internal AbortController with the caller's signal so the
  // ReadableStream's cancel() handler (fired when the client disconnects /
  // tab closes) can abort the in-flight OpenAI call AND reach into the
  // tool-execution loop. Without this, closing the browser tab left
  // long-running tool subprocesses (ship_via_claude_code can run 60s+)
  // running to completion since the per-turn signal check only fires at
  // turn boundaries.
  const internalAbort = new AbortController();
  const onClientAbort = () => internalAbort.abort();
  input.signal?.addEventListener("abort", onClientAbort);

  // Heartbeat so long tool waits don't get closed by browsers/proxies that
  // assume an idle SSE connection is dead. Mirrors streamDirectClaude.
  let heartbeat: ReturnType<typeof setInterval> | null = null;

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const send = (frame: unknown) => {
        try {
          controller.enqueue(sseFrame(frame));
        } catch {
          /* ignore */
        }
      };
      const keepalive = () => {
        try {
          controller.enqueue(new TextEncoder().encode(": keepalive\n\n"));
        } catch {
          /* swallow */
        }
      };
      heartbeat = setInterval(keepalive, 15_000);
      let failureStreak = 0;
      const failureLog: string[] = [];
      let rescueFired = false;
      let assistantText = "";
      const accum = (chunk: string) => {
        assistantText += chunk;
        if (assistantText.length > 64 * 1024) {
          assistantText = assistantText.slice(-32 * 1024);
        }
      };
      try {
        send({ session: input.sessionId });
        send({ brain: "qwen", model: env.LAMBDA_MODEL });
        for (let turn = 0; turn < MAX_TURNS; turn += 1) {
          if (internalAbort.signal.aborted) {
            send({ error: "client disconnected" });
            break;
          }
          // Streaming completion. Accumulate tool_call deltas by index
          // (OpenAI streams `function.arguments` in fragments) and finalize
          // before the existing tool-dispatch logic runs.
          const streamIter = await client.chat.completions.create({
            model: env.LAMBDA_MODEL,
            messages,
            ...(tools.length > 0
              ? { tools, tool_choice: "auto" as const }
              : {}),
            temperature: 0.4,
            stream: true,
          }, { signal: internalAbort.signal });
          let streamedText = "";
          // Index → partial tool call. Each chunk's tool_calls deltas have
          // an `index` we accumulate against; arguments come in fragments.
          const partialToolCalls = new Map<number, {
            id: string;
            name: string;
            argsBuf: string;
          }>();
          for await (const chunk of streamIter) {
            if (internalAbort.signal.aborted) break;
            const delta = chunk.choices?.[0]?.delta;
            if (!delta) continue;
            if (typeof delta.content === "string" && delta.content.length > 0) {
              streamedText += delta.content;
              accum(delta.content);
              send({ token: delta.content });
            }
            const tc = delta.tool_calls;
            if (Array.isArray(tc)) {
              for (const piece of tc) {
                const idx = typeof piece.index === "number" ? piece.index : 0;
                const cur = partialToolCalls.get(idx) ?? { id: "", name: "", argsBuf: "" };
                if (typeof piece.id === "string" && piece.id) cur.id = piece.id;
                if (piece.function?.name) cur.name = piece.function.name;
                if (typeof piece.function?.arguments === "string") {
                  cur.argsBuf += piece.function.arguments;
                }
                partialToolCalls.set(idx, cur);
              }
            }
          }
          // Reconstruct the assistant message shape the existing code expects.
          const finalToolCalls = Array.from(partialToolCalls.values())
            .filter((p) => p.id && p.name)
            .map((p) => ({
              id: p.id,
              type: "function" as const,
              function: { name: p.name, arguments: p.argsBuf || "{}" },
            }));
          const msg = {
            role: "assistant" as const,
            content: streamedText,
            tool_calls: finalToolCalls.length > 0 ? finalToolCalls : undefined,
          };
          if (!msg.content && !msg.tool_calls) {
            send({ error: "empty response" });
            break;
          }

          const toolCalls = (msg.tool_calls ?? []).filter(isFnToolCall);
          if (toolCalls.length > 0) {
            messages.push({
              role: "assistant",
              content: msg.content ?? "",
              tool_calls: toolCalls.map((tc) => ({
                id: tc.id,
                type: "function" as const,
                function: { name: tc.function.name, arguments: tc.function.arguments },
              })),
            });
            let explicitRescueResult: string | null = null;
            for (const tc of toolCalls) {
              const fnName = tc.function.name;
              const rawArgs = tc.function.arguments || "{}";
              send({ tool_start: { id: tc.id, name: fnName, args: rawArgs } });
              let parsed: Record<string, unknown> | null = null;
              try {
                parsed = JSON.parse(rawArgs) as Record<string, unknown>;
              } catch (parseErr) {
                // Don't dispatch the tool with empty {} — that turns "model
                // emitted broken JSON for run_claude_code" into "spawn a
                // subprocess with undefined prompt". Surface the parse error
                // as an is_error tool result and skip dispatch.
                const errMsg = (parseErr as Error).message;
                const errResult = JSON.stringify({
                  ok: false,
                  is_error: true,
                  error: `invalid JSON arguments: ${errMsg}`,
                  raw: rawArgs.slice(0, 500),
                });
                send({ tool_result: { id: tc.id, name: fnName, result: clip(errResult, 1200) } });
                messages.push({ role: "tool", tool_call_id: tc.id, content: errResult });
                failureStreak += 1;
                failureLog.push(`[${fnName}] invalid JSON args`);
                if (failureLog.length > 20) failureLog.shift();
                continue;
              }
              let result = "";
              try {
                result = await executeTool(fnName, parsed, input.brainLabel, input.signal);
              } catch (err) {
                result = JSON.stringify({ ok: false, error: (err as Error).message });
              }
              send({ tool_result: { id: tc.id, name: fnName, result: clip(result, 1200) } });
              messages.push({ role: "tool", tool_call_id: tc.id, content: result });

              if (fnName === "rescue_with_claude_code") {
                explicitRescueResult = result;
              } else if (isFailureResult(result)) {
                failureStreak += 1;
                failureLog.push(`[${fnName}] ${clip(result, 200)}`);
                if (failureLog.length > 20) failureLog.shift();
              } else {
                failureStreak = 0;
              }
            }

            if (explicitRescueResult) {
              const finalText = rescueFinalText(explicitRescueResult);
              accum(finalText);
              const parts = finalText.match(/\S+\s*|\s+/g) ?? [finalText];
              for (const p of parts) send({ token: p });
              break;
            }

            if (!rescueFired && failureStreak >= FAILURE_THRESHOLD) {
              rescueFired = true;
              const symptom = `${failureStreak} consecutive tool failures.\nLast failures:\n${failureLog.slice(-5).join("\n")}`;
              const rescueId = `auto-rescue-${Date.now()}`;
              send({
                tool_start: {
                  id: rescueId,
                  name: "rescue_with_claude_code",
                  args: JSON.stringify({ symptom, mode: "diagnose", auto: true }),
                },
              });
              let rescueResult = "";
              try {
                rescueResult = await executeTool(
                  "rescue_with_claude_code",
                  { symptom, mode: "diagnose" },
                  input.brainLabel,
                  input.signal,
                );
              } catch (err) {
                rescueResult = JSON.stringify({ ok: false, error: (err as Error).message });
              }
              send({
                tool_result: {
                  id: rescueId,
                  name: "rescue_with_claude_code",
                  result: clip(rescueResult, 1500),
                },
              });
              messages.push({
                role: "system",
                content: `Watchdog auto-escalated after ${failureStreak} failures. Claude Code's diagnosis follows; use it to pick a different approach. Do NOT keep retrying the failed tool.\n\n${rescueResult}`,
              });
              const finalText =
                `Watchdog auto-rescue completed after ${failureStreak} consecutive tool failures. ` +
                `Claude Code returned a diagnosis in the rescue_with_claude_code result, so I stopped retrying the failed tool.`;
              accum(finalText);
              const parts = finalText.match(/\S+\s*|\s+/g) ?? [finalText];
              for (const p of parts) send({ token: p });
              failureStreak = 0;
              break;
            }
            continue;
          }

          // Text was already streamed token-by-token above; don't emit
          // it twice. accum was also called inside the streaming loop, so
          // assistantText already includes the content.
          // Text already streamed token-by-token in the chunk loop above.
          break;
        }
        // Surface a turn-budget message rather than a silent [DONE] when every turn was a tool call.
        if (!assistantText) {
          const fallback = `Reached the ${MAX_TURNS}-turn tool budget without producing a final answer. The most recent tool result is available in the chat. Re-prompt me to summarize or take a different approach.`;
          accum(fallback);
          const parts = fallback.match(/\S+\s*|\s+/g) ?? [fallback];
          for (const p of parts) send({ token: p });
        }
        send("[DONE]");
      } catch (err) {
        send({ error: (err as Error)?.message ?? "stream error" });
        send("[DONE]");
      } finally {
        if (heartbeat) {
          clearInterval(heartbeat);
          heartbeat = null;
        }
        if (assistantText) {
          try {
            await appendMessage(input.sessionId, {
              role: "assistant",
              content: assistantText,
              timestamp: new Date().toISOString(),
            });
          } catch (err) {
            console.warn("[chat/qwen] persist failed:", (err as Error).message);
          }
        }
        controller.close();
        input.signal?.removeEventListener("abort", onClientAbort);
      }
    },
    cancel() {
      // Browser closed the tab / aborted the fetch — propagate so the
      // OpenAI call returns and any in-flight tool subprocess sees the
      // signal at its next await point.
      if (heartbeat) {
        clearInterval(heartbeat);
        heartbeat = null;
      }
      internalAbort.abort();
      input.signal?.removeEventListener("abort", onClientAbort);
    },
  });

  return new Response(stream, { status: 200, headers: streamHeaders("qwen") });
}

async function streamBedrock(input: {
  message: string;
  history: ChatMessage[];
  brainLabel: string;
  sessionId: string;
  signal?: AbortSignal;
}): Promise<Response> {
  // Note: the previous implementation awaited `await import("@/lib/bedrock")`
  // and built `messages` BEFORE constructing the ReadableStream. If the
  // dynamic import or buildInitialMessages threw (e.g. AWS creds missing,
  // ESM build error), the rejection escaped before any controller existed,
  // so the client received no stream / no `[DONE]` and just hung. Move
  // both the import AND the initial sends INSIDE start()'s try/finally so
  // every error path closes the controller and emits `[DONE]`.

  const MAX_TURNS = 6;
  const FAILURE_THRESHOLD = 3;
  const HISTORY_CAP = 40;

  // Heartbeat so long Bedrock turns + tool waits don't get reaped by
  // browsers/proxies (mirrors streamDirectClaude / streamQwen).
  let heartbeat: ReturnType<typeof setInterval> | null = null;

  // BUG_AUDIT #067: previously the bedrock stream's cancel() only
  // cleared the heartbeat — in-flight Bedrock + tool work kept
  // running, burning Bedrock spend after the client disconnected.
  // Mirror the qwen/claude streams: an internal AbortController is
  // forwarded into bedrockTurn and executeTool, and cancel()/
  // input.signal abort propagate into it.
  const internalAbortBedrock = new AbortController();
  const onClientAbortBedrock = () => internalAbortBedrock.abort();
  input.signal?.addEventListener("abort", onClientAbortBedrock);

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const send = (frame: unknown) => {
        try {
          controller.enqueue(sseFrame(frame));
        } catch {
          /* ignore */
        }
      };
      const keepalive = () => {
        try {
          controller.enqueue(new TextEncoder().encode(": keepalive\n\n"));
        } catch {
          /* swallow */
        }
      };
      heartbeat = setInterval(keepalive, 15_000);

      let failureStreak = 0;
      const failureLog: string[] = [];
      let rescueFired = false;
      let assistantText = "";
      // Hold the ledger handle here so finally can close it on every
      // exit path — otherwise a streaming request leaks a SQLite fd.
      let ledgerDb: import("@/lib/leads/db").LeadsDb | null = null;
      const accum = (chunk: string) => {
        assistantText += chunk;
        if (assistantText.length > 64 * 1024) {
          assistantText = assistantText.slice(-32 * 1024);
        }
      };

      // Send {session} BEFORE the dynamic import so the client gets a first-frame ack with no cold-import latency.
      send({ session: input.sessionId });
      try {
        const {
          bedrockTurn,
          toAnthropicTools,
          buildInitialMessages,
          appendAssistantAndToolResults,
          appendSystemNote,
        } = await import("@/lib/bedrock");
        const { dailyCapExceeded, recordBedrockUsage } = await import(
          "@/lib/leads/cost-ledger"
        );
        const { openLeadsDb } = await import("@/lib/leads/db");
        const { resolveLeadsDbPath } = await import("@/lib/leads/db-path");
        ledgerDb = openLeadsDb(resolveLeadsDbPath());
        const systemPrompt = buildSystemPrompt();
        const tools = shouldAnswerWithoutTools(input.message)
          ? []
          : toAnthropicTools(TOOLS);
        const messages = buildInitialMessages({
          systemPrompt,
          history: input.history.slice(-HISTORY_CAP),
          userMessage: input.message,
          tools,
        });
        const bedrockModelId =
          process.env.BEDROCK_MODEL_ID ?? "us.anthropic.claude-sonnet-4-6";
        send({ brain: "bedrock", model: bedrockModelId });

        for (let turn = 0; turn < MAX_TURNS; turn += 1) {
          if (input.signal?.aborted || internalAbortBedrock.signal.aborted) {
            send({ error: "client disconnected" });
            break;
          }
          // Pre-invoke daily-cap check — share the cost ledger with email
          // drafts and the leads classifier. Without this, a long agentic
          // chat session could blow past LEADS_DAILY_CAP_USD before any
          // ledger write fires.
          if (dailyCapExceeded(ledgerDb)) {
            send({ error: "daily AI cost cap reached — try again tomorrow or raise LEADS_DAILY_CAP_USD" });
            break;
          }
          const { result } = await bedrockTurn(messages, systemPrompt, tools, internalAbortBedrock.signal);

          if (result.usage) {
            send({ usage: result.usage });
            // Record into the shared ledger so the cap is enforced across
            // chat + email drafts + classifier. Failures are logged-only
            // (we don't want a ledger glitch to drop the chat reply).
            try {
              recordBedrockUsage(ledgerDb, {
                modelId: bedrockModelId,
                inputTokens: result.usage.input_tokens ?? 0,
                outputTokens: result.usage.output_tokens ?? 0,
                surface: "chat",
              });
            } catch (ledgerErr) {
              console.warn(
                `[chat] cost-ledger write failed: ${(ledgerErr as Error).message}`,
              );
            }
          }

          if (result.toolCalls.length === 0) {
            const text = result.text;
            if (text) {
              accum(text);
              const parts = text.match(/\S+\s*|\s+/g) ?? [text];
              for (const p of parts) send({ token: p });
            }
            break;
          }

          const toolResults: Array<{ id: string; content: string; isError?: boolean }> = [];
          let explicitRescueResult: string | null = null;
          for (const tc of result.toolCalls) {
            send({ tool_start: { id: tc.id, name: tc.name, args: tc.rawArgs } });
            let runResult = "";
            let isError = false;
            if (tc.inputMalformed) {
              // BUG_AUDIT #050 — model returned a non-object tool input.
              // Don't dispatch into executeTool with `{}` (would crash on
              // `args.foo.bar`); surface a clear error so the model can
              // self-correct on the next turn.
              runResult = JSON.stringify({
                ok: false,
                error: `tool ${tc.name} called with malformed input (expected non-array object); raw=${clip(tc.rawArgs, 200)}`,
              });
              isError = true;
            } else {
              try {
                runResult = await executeTool(tc.name, tc.args, input.brainLabel, internalAbortBedrock.signal);
              } catch (err) {
                runResult = JSON.stringify({ ok: false, error: (err as Error).message });
              }
            }
            send({
              tool_result: { id: tc.id, name: tc.name, result: clip(runResult, 1200) },
            });
            toolResults.push({ id: tc.id, content: runResult, isError });

            if (tc.name === "rescue_with_claude_code") {
              explicitRescueResult = runResult;
            } else if (isFailureResult(runResult)) {
              failureStreak += 1;
              failureLog.push(`[${tc.name}] ${clip(runResult, 200)}`);
              if (failureLog.length > 20) failureLog.shift();
            } else {
              failureStreak = 0;
            }
          }

          appendAssistantAndToolResults(messages, result.assistantBlocks, toolResults);

          if (explicitRescueResult) {
            const finalText = rescueFinalText(explicitRescueResult);
            accum(finalText);
            const parts = finalText.match(/\S+\s*|\s+/g) ?? [finalText];
            for (const p of parts) send({ token: p });
            break;
          }

          if (!rescueFired && failureStreak >= FAILURE_THRESHOLD) {
            rescueFired = true;
            const symptom = `${failureStreak} consecutive tool failures.\nLast failures:\n${failureLog.slice(-5).join("\n")}`;
            const rescueId = `auto-rescue-${Date.now()}`;
            send({
              tool_start: {
                id: rescueId,
                name: "rescue_with_claude_code",
                args: JSON.stringify({ symptom, mode: "diagnose", auto: true }),
              },
            });
            let rescueResult = "";
            try {
              rescueResult = await executeTool(
                "rescue_with_claude_code",
                { symptom, mode: "diagnose" },
                input.brainLabel,
                internalAbortBedrock.signal,
              );
            } catch (err) {
              rescueResult = JSON.stringify({ ok: false, error: (err as Error).message });
            }
            send({
              tool_result: {
                id: rescueId,
                name: "rescue_with_claude_code",
                result: clip(rescueResult, 1500),
              },
            });
            appendSystemNote(
              messages,
              `Watchdog auto-escalated after ${failureStreak} failures. Claude Code's diagnosis follows; use it to pick a different approach. Do NOT keep retrying the failed tool.\n\n${rescueResult}`,
            );
            const finalText =
              `Watchdog auto-rescue completed after ${failureStreak} consecutive tool failures. ` +
              `Claude Code returned a diagnosis in the rescue_with_claude_code result, so I stopped retrying the failed tool.`;
            accum(finalText);
            const parts = finalText.match(/\S+\s*|\s+/g) ?? [finalText];
            for (const p of parts) send({ token: p });
            failureStreak = 0;
            break;
          }
        }
        // Turn-budget exhaustion guard (bedrock variant of the qwen branch above).
        if (!assistantText) {
          const fallback = `Reached the ${MAX_TURNS}-turn tool budget without producing a final answer. Re-prompt me to summarize or take a different approach.`;
          accum(fallback);
          const parts = fallback.match(/\S+\s*|\s+/g) ?? [fallback];
          for (const p of parts) send({ token: p });
        }
        send("[DONE]");
      } catch (err) {
        send({ error: (err as Error)?.message ?? "stream error" });
        send("[DONE]");
      } finally {
        if (heartbeat) {
          clearInterval(heartbeat);
          heartbeat = null;
        }
        if (ledgerDb) {
          try { ledgerDb.close(); } catch { /* ignore */ }
          ledgerDb = null;
        }
        if (assistantText) {
          try {
            await appendMessage(input.sessionId, {
              role: "assistant",
              content: assistantText,
              timestamp: new Date().toISOString(),
            });
          } catch (err) {
            console.warn("[chat/bedrock] persist failed:", (err as Error).message);
          }
        }
        // BUG_AUDIT #067: detach the client-abort listener once the
        // stream completes naturally so we don't leak the listener
        // when the same input.signal is reused later.
        input.signal?.removeEventListener("abort", onClientAbortBedrock);
        try {
          controller.close();
        } catch {
          /* ignore */
        }
      }
    },
    cancel() {
      // BUG_AUDIT #067: propagate the cancel into the abort controller
      // so any in-flight Bedrock stream / tool subprocess sees the
      // signal at its next await point.
      if (heartbeat) {
        clearInterval(heartbeat);
        heartbeat = null;
      }
      internalAbortBedrock.abort();
      input.signal?.removeEventListener("abort", onClientAbortBedrock);
    },
  });

  return new Response(stream, { status: 200, headers: streamHeaders("bedrock") });
}

export async function POST(request: Request) {
  // previously the chat route had no auth gate, so any local
  // process could drive the tool-capable agent loop (Claude/Codex,
  // git, channels, flows). Require route auth before parsing.
  const guard = requireRouteAuth(request);
  if (!guard.ok) return guard.response;

  // per-IP-ish rate limit to keep a single caller from burning LLM
  // budget. 10 requests / minute is generous for human use, prevents
  // a runaway loop or tab from spending unbounded tokens.
  // BUG_AUDIT #064: derive the bucket key from a *hashed* principal so
  // bearer tokens never become heap-resident in the bucket map.
  const rlKey = "chat:" + principalKeyFromRequest(request);
  const rl = rateLimitTake(rlKey, { limit: 10, windowMs: 60_000 });
  if (!rl.ok) return rateLimitResponse(rl.retryAfterSec);

  try {
    await ensureBooted();
  } catch {
    /* continue */
  }

  // BUG_AUDIT #066: previously `await request.json()` accepted an
  // unbounded body — a single rogue caller could buffer GB of JSON.
  // 1 MiB is generous: even a long history payload (200 messages *
  // 4KB each) is comfortably under it.
  const MAX_CHAT_BODY = 1 * 1024 * 1024;
  const { boundedJsonBody } = await import("@/lib/route-helpers");
  const parsedChat = await boundedJsonBody<ChatRequestBody>(
    request,
    MAX_CHAT_BODY,
    (x): x is ChatRequestBody => !!x && typeof x === "object" && !Array.isArray(x),
  );
  if (!parsedChat.ok) {
    return new Response(parsedChat.error, { status: parsedChat.status });
  }
  const body = parsedChat.body;
  const message = (body?.message ?? body?.text ?? "").toString();
  if (!message.trim()) return new Response("empty message", { status: 400 });
  // Trusted history comes from server-side session storage (filled below
  // after we resolve sessionId), NOT from body.history — a client could
  // forge assistant turns to steer the tool-capable loop or inject system
  // prompts that override safety/tool-selection instructions. We keep the
  // body.history filter as a defense-in-depth log but never feed it to
  // the model.
  const rawHistory = Array.isArray(body.history) ? body.history : [];
  if (rawHistory.length > 0) {
    const droppedNonUserOrAssistant = rawHistory.filter(
      (h) => h.role !== "user" && h.role !== "assistant",
    ).length;
    if (droppedNonUserOrAssistant > 0) {
      console.warn(
        `[chat] body.history contained ${droppedNonUserOrAssistant} non-user/assistant entries (ignored — server-side history is canonical)`,
      );
    }
  }
  const brain = pickBrain(body.brain);
  const bedrockModelId = process.env.BEDROCK_MODEL_ID ?? "us.anthropic.claude-sonnet-4-6";
  const brainLabel =
    brain === "bedrock"
      ? `${bedrockModelId} on AWS Bedrock`
      : `${env.LAMBDA_MODEL} via ${env.LAMBDA_BASE_URL}`;
  const directClaude = explicitClaudeCodeRequest(message);

  // Resolve session id up front and persist the user message immediately so
  // an interrupted run still leaves a trail on disk.
  const requestedSessionId =
    typeof body.sessionId === "string" && body.sessionId.length > 0
      ? body.sessionId
      : undefined;
  const userTimestamp = new Date().toISOString();
  const userPersist = await appendMessage(requestedSessionId, {
    role: "user",
    content: message,
    timestamp: userTimestamp,
  });
  const sessionId = userPersist.sessionId;
  if (!userPersist.appended) {
    // Persistence failed — the route was about to advertise a sessionId
    // that has no record of this user turn, then load empty server-side
    // history into the model. Fail loud with 503 so the client sees the
    // problem instead of getting a silent "lost message" experience.
    return new Response(
      JSON.stringify({ error: "could not persist user message; refusing to start streaming reply" }),
      { status: 503, headers: { "Content-Type": "application/json" } },
    );
  }

  // Load trusted history from disk AFTER appending the new user turn.
  // The persisted log is the authoritative source — `body.history` is
  // rejected (above) so a forged client can't inject assistant turns.
  // The trailing turn is the user message we just persisted; drop it from
  // history (the route passes the live `message` separately) so we don't
  // double-send.
  const HISTORY_CAP = 200;
  let trustedHistory: ChatMessage[] = [];
  try {
    const persisted = await readMessages(sessionId, HISTORY_CAP);
    trustedHistory = persisted
      .filter((m) => m.role === "user" || m.role === "assistant")
      .slice(0, -1) // drop the user message we just appended
      .map((m) => ({
        role: m.role as ChatMessage["role"],
        content: m.content,
        timestamp: m.timestamp ?? m.ts,
      }));
  } catch (err) {
    console.warn(`[chat] readMessages failed for ${sessionId}: ${(err as Error).message}`);
  }
  const history = trustedHistory;

  // Thread the client's AbortSignal so a closed tab cancels in-flight Bedrock/Lambda calls and the agentic loop.
  if (directClaude) {
    return streamDirectClaude({ directClaude, brain, brainLabel, sessionId, signal: request.signal });
  }
  if (brain === "bedrock") {
    return streamBedrock({ message, history, brainLabel, sessionId, signal: request.signal });
  }
  return streamQwen({ message, history, brainLabel, sessionId, signal: request.signal });
}
