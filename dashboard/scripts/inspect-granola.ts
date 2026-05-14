import { readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

const root = path.join(homedir(), "Library", "Application Support", "Granola");
function walk(dir: string, depth = 0) {
  if (depth > 3) return;
  for (const f of readdirSync(dir)) {
    const full = path.join(dir, f);
    const s = statSync(full);
    console.log(" ".repeat(depth * 2), s.isDirectory() ? "[D]" : "[F]", f, s.isFile() ? `(${s.size}b)` : "");
    if (s.isDirectory()) walk(full, depth + 1);
  }
}
walk(root);
