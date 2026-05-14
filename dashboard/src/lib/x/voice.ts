import { promises as fs } from "node:fs";
import { join } from "node:path";
import { env } from "@/lib/env";

export interface VoiceExample {
  filename: string;
  body: string;
  why?: string;
}

const FRONTMATTER_RE = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/;
const STOPWORDS = new Set([
  "a","an","the","and","or","but","is","are","was","were","be","been","being",
  "of","to","in","on","at","for","with","by","from","as","into","over","under",
  "i","you","we","they","he","she","it","this","that","these","those",
  "have","has","had","do","does","did","will","would","could","should","may","might",
  "not","no","so","if","then","than","too","very","just","also","only",
]);

function voiceDir(): string {
  return join(env.HOME, ".openclaw", "dashboard", "channels", "x", "voice");
}

function tokenize(s: string): Set<string> {
  // Tokens >= 1 char so short discriminative terms ("AI", "X", "5G", "DB", "JS", "go") aren't dropped.
  return new Set(
    s
      .toLowerCase()
      .replace(/https?:\/\/\S+/g, " ")
      .replace(/[^a-z0-9\s]/g, " ")
      .split(/\s+/)
      .filter((t) => t.length >= 1 && !STOPWORDS.has(t)),
  );
}

function jaccard(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let intersect = 0;
  for (const t of a) if (b.has(t)) intersect++;
  return intersect / (a.size + b.size - intersect);
}

function parseFile(filename: string, raw: string): VoiceExample {
  const m = raw.match(FRONTMATTER_RE);
  if (!m) {
    return { filename, body: raw.trim() };
  }
  const yamlBlock = m[1];
  const body = m[2].trim();
  const whyMatch = yamlBlock.match(/^why:\s*(.+?)\s*$/m);
  return {
    filename,
    body,
    why: whyMatch ? whyMatch[1].replace(/^"(.*)"$/, "$1") : undefined,
  };
}

export async function loadVoice(): Promise<VoiceExample[]> {
  const dir = voiceDir();
  // Only regular files: symlinks return isFile=false so a planted `evil.md → /etc/passwd` can't reach the prompt.
  let dirents: import("node:fs").Dirent[];
  try {
    dirents = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const out: VoiceExample[] = [];
  for (const dirent of dirents) {
    if (!dirent.isFile()) continue;
    const name = dirent.name;
    if (!name.endsWith(".md")) continue;
    try {
      const raw = await fs.readFile(join(dir, name), "utf8");
      out.push(parseFile(name, raw));
    } catch {
      /* skip unreadable */
    }
  }
  return out;
}

/**
 * Pick examples most similar to `target` (a tweet text or topic). When
 * `target` is null we sample randomly to give the model a representative
 * cross-section. Returns up to `n` examples.
 */
/** Fisher–Yates shuffle. Uniform; replaces the buggy `sort(() => random - 0.5)`. */
function shuffle<T>(arr: T[]): T[] {
  const out = [...arr];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

export function selectExamples(
  examples: VoiceExample[],
  target: string | null,
  n: number,
): VoiceExample[] {
  if (examples.length === 0) return [];
  if (n <= 0) return [];
  if (!target) {
    return shuffle(examples).slice(0, n);
  }
  const targetTokens = tokenize(target);
  const scored = examples
    .map((ex) => ({ ex, score: jaccard(targetTokens, tokenize(ex.body)) }))
    .sort((a, b) => b.score - a.score);
  // If everything scored zero, fall back to a uniform random sample for
  // diversity rather than returning the first N alphabetically.
  if (scored[0].score === 0) {
    return shuffle(examples).slice(0, n);
  }
  return scored.slice(0, n).map((s) => s.ex);
}

export function formatExamplesForPrompt(examples: VoiceExample[]): string {
  if (examples.length === 0) return "";
  const lines: string[] = [];
  examples.forEach((ex, i) => {
    lines.push(`<example index="${i + 1}">`);
    if (ex.why) lines.push(`<why>${ex.why}</why>`);
    lines.push(`<tweet>${ex.body}</tweet>`);
    lines.push(`</example>`);
  });
  return lines.join("\n");
}
