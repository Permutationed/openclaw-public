/**
 * Centralized cwd allow-list for any subprocess launch driven by model
 * tool-call inputs (run_claude_code, run_codex, the standalone
 * /api/actions/claude route, etc).
 *
 * Both the standalone Claude action route and the chat tool paths must call
 * `assertAllowedCwd(path)` BEFORE handing the path to a subprocess. The chat
 * route's `resolveProjectCwd` also gates its successful return on this list,
 * so model-produced absolute paths like "/tmp" or "/etc" cannot bypass the
 * filesystem boundary the standalone route enforces.
 *
 * Allowed roots: ~/code, ~/conductor, ~/Documents, ~/.openclaw.
 *
 * `assertAllowedCwd` THROWS — callers should catch and surface a 400/error.
 * `isAllowedCwd` is the same predicate but non-throwing for callers that
 * need to make a routing decision rather than fail closed.
 */

import { lstatSync, realpathSync } from "node:fs";
import { resolve, sep } from "node:path";
import { env } from "@/lib/env";

function buildAllowedPrefixes(): readonly string[] {
  return [
    resolve(env.HOME, "code"),
    resolve(env.HOME, "conductor"),
    resolve(env.HOME, "Documents"),
    resolve(env.HOME, ".openclaw"),
  ];
}

const ALLOWED_PREFIXES = buildAllowedPrefixes();

/** Human-readable summary of the allow-list, suitable for error messages. */
export const ALLOWED_CWD_DESCRIPTION =
  "~/code, ~/conductor, ~/Documents, ~/.openclaw";

function expandTilde(p: string): string {
  if (p === "~") return env.HOME;
  if (p.startsWith("~/")) return resolve(env.HOME, p.slice(2));
  return p;
}

function isUnderAnyAllowed(abs: string): boolean {
  return ALLOWED_PREFIXES.some(
    (root) => abs === root || abs.startsWith(root + sep),
  );
}

/**
 * `true` iff `p` is empty (caller will use the default cwd) or resolves
 * inside one of the allow-listed roots.
 *
 * H2 followup: also resolve symlinks via `realpathSync` so a symlink
 * planted under an allowed root can't escape the boundary, and expand
 * `~`/`~/` so chat's tilde-expanded value is consistent with the standalone
 * route's input. Both the lexical resolve AND the realpath must land under
 * an allowed root — failing realpath (path doesn't exist) falls back to the
 * lexical check (still safe; we never authorize a non-existent escape path).
 */
export function isAllowedCwd(p: string | null | undefined): boolean {
  if (!p) return true; // no cwd → spawn uses default; safe
  const expanded = expandTilde(p);
  const abs = resolve(expanded);
  if (!isUnderAnyAllowed(abs)) return false;
  // H2 followup-3: distinguish three cases via lstat (which doesn't
  // follow symlinks):
  //   1. Path doesn't exist at all → ALLOW (the lexical check above
  //      already passed; the subprocess will fail to spawn harmlessly,
  //      no privilege escalation possible).
  //   2. Path is a regular file/directory → require realpathSync to also
  //      land under an allowed root (catches resolved nested symlinks).
  //   3. Path IS a symlink → require realpathSync to succeed AND land
  //      under an allowed root. Dangling symlinks fail closed because a
  //      symlink whose target appears later (mid-race) could escape.
  let lst;
  try {
    lst = lstatSync(abs);
  } catch {
    // BUG #002 (P0): rejecting nonexistent paths closes a TOCTOU window.
    // Previously we ALLOWed nonexistent cwds on the assumption that spawn
    // would fail with ENOENT. But between this check and spawn, an attacker
    // (or unrelated process) can plant a symlink at `abs` pointing outside
    // the allowed roots; the kernel resolves the symlink at spawn time, so
    // the subprocess actually starts in the symlink target. Refuse upfront
    // so callers that legitimately need to spawn into a fresh directory
    // must create it first (then we re-validate via the lstat path).
    return false;
  }
  if (lst.isSymbolicLink()) {
    // case 3: must resolve cleanly to inside the allow-list
    try {
      const real = realpathSync(abs);
      return isUnderAnyAllowed(real);
    } catch {
      return false; // dangling symlink — fail closed
    }
  }
  // case 2: still resolve to catch nested symlinks anywhere along the way
  try {
    const real = realpathSync(abs);
    if (!isUnderAnyAllowed(real)) return false;
  } catch (e) {
    // BUG_AUDIT #034: realpathSync can fail (e.g. EACCES, ENOENT race, or
    // a component removed between lstat and realpath). Fail closed — do NOT
    // fall through to `return true`. Returning false here means the caller
    // must ensure the path is stable and accessible before we authorize it.
    return false;
  }
  return true;
}

/** Throws if `p` is set and not in the allow-list. No-op for empty input. */
export function assertAllowedCwd(p: string | null | undefined): void {
  if (!isAllowedCwd(p)) {
    throw new Error(
      `cwd not in allow-list (${ALLOWED_CWD_DESCRIPTION})`,
    );
  }
}

/** Exposed for tests + callers that want to log the active allow-list. */
export function allowedCwdPrefixes(): readonly string[] {
  return ALLOWED_PREFIXES;
}
