import { promises as fsp } from "node:fs";
import { writeFileAtomic } from "@/lib/x/locks";

/**
 * Generic JSONL helpers used across X queue, x-likes (VOICE) corpus, and
 * pacer queue. Three call sites previously each had their own copies with
 * the same per-line-parse-resilience pattern; this is the one source of
 * truth.
 *
 * - `readJsonlFile` returns [] for missing/empty files (no throw).
 * - Per-line parse: a single corrupt row is skipped, not the whole file.
 * - `appendJsonlLine` is plain append (caller wraps in lock).
 * - `rewriteJsonlAtomic` is tmp+rename (caller wraps in lock).
 */

export async function readJsonlFile<T>(path: string): Promise<T[]> {
  let raw: string;
  try {
    raw = await fsp.readFile(path, "utf8");
  } catch {
    return [];
  }
  if (!raw.trim()) return [];
  return raw
    .split(/\r?\n/)
    .filter((l) => l.trim())
    .map((l) => {
      try {
        return JSON.parse(l) as T;
      } catch {
        return null;
      }
    })
    .filter((x): x is T => x !== null);
}

export async function appendJsonlLine<T>(path: string, item: T): Promise<void> {
  await fsp.appendFile(path, JSON.stringify(item) + "\n", "utf8");
}

export async function rewriteJsonlAtomic<T>(path: string, items: T[]): Promise<void> {
  const data = items.length ? items.map((i) => JSON.stringify(i)).join("\n") + "\n" : "";
  await writeFileAtomic(path, data);
}
