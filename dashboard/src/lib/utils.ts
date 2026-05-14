import { clsx, type ClassValue } from "clsx";
import { twMerge } from "tailwind-merge";

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

// E2-22: regex matching `YYYY-MM-DD` so we can pin date-only strings to
// local-midnight rather than discarding them with the fallback.
const DATE_ONLY_RE = /^\d{4}-\d{2}-\d{2}$/;

export function fmtRelative(
  iso: string | null | undefined,
  opts: { fallback?: string; now?: number } = {},
): string {
  const fallback = opts.fallback ?? "—";
  if (!iso) return fallback;
  if (typeof iso !== "string") return fallback;
  // E2-22: accept date-only ISO strings (YYYY-MM-DD) by anchoring them to
  // local midnight rather than rendering "—". Other non-T strings still fall
  // back so we don't accidentally parse arbitrary strings.
  let normalized = iso;
  if (!iso.includes("T")) {
    if (!DATE_ONLY_RE.test(iso)) return fallback;
    normalized = `${iso}T00:00:00`;
  }
  const t = new Date(normalized).getTime();
  if (!Number.isFinite(t)) return fallback;
  const now = opts.now ?? Date.now();
  const diffMs = now - t;
  if (diffMs < 0) return "just now";
  const sec = Math.round(diffMs / 1000);
  if (sec < 60) return `${sec}s ago`;
  const min = Math.round(sec / 60);
  if (min < 60) return `${min}m ago`;
  const hr = Math.round(min / 60);
  if (hr < 24) return `${hr}h ago`;
  const day = Math.round(hr / 24);
  return `${day}d ago`;
}

export function shortId(id: string): string {
  return id.slice(0, 8);
}

export function slugify(s: string): string {
  return s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);
}

export function fmtDuration(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  const sec = ms / 1000;
  if (sec < 60) return `${sec.toFixed(1)}s`;
  const min = sec / 60;
  return `${min.toFixed(1)}m`;
}

export function toMB(bytes: number): number {
  return Math.round((bytes / 1024 / 1024) * 10) / 10;
}

// E2-23: surface that we're falling back to 501 when getuid isn't available
// (Windows or restricted runtimes). Callers should treat the fallback as
// "uid unknown" rather than authoritative; we keep the numeric return so
// existing call sites continue to compile.
let currentUidFallbackWarned = false;
export function currentUid(): number {
  const uid = process.getuid?.();
  if (typeof uid === "number" && Number.isFinite(uid)) return uid;
  if (!currentUidFallbackWarned) {
    console.warn(
      "[utils] currentUid: process.getuid unavailable; falling back to 501 (macOS default first-user). Treat as unknown.",
    );
    currentUidFallbackWarned = true;
  }
  return 501;
}

/** Read JSON body; null on parse error so callers can return their own 400 instead of leaking a 500 stack. */
export async function tryReadJson<T = unknown>(req: Request): Promise<T | null> {
  try {
    return (await req.json()) as T;
  } catch {
    return null;
  }
}
