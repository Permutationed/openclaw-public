import { promises as fs } from "node:fs";
import { join } from "node:path";
import { env } from "@/lib/env";
import { readTargets } from "@/lib/campaigns/targets";

export interface CampaignSummary {
  slug: string;
  dir: string;
  vendor: string | null;
  createdAt: string | null;
  targetsFile: string;
  targetCount: number;
  withProfileUrl: number;
  withEmail: number;
  hasTemplate: boolean;
  hasInstructions: boolean;
  hasReadme: boolean;
}

export async function listCampaigns(): Promise<CampaignSummary[]> {
  const root = env.CAMPAIGNS_DIR;
  let entries: string[] = [];
  try {
    const read = await fs.readdir(root, { withFileTypes: true });
    entries = read.filter((d) => d.isDirectory()).map((d) => d.name);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    // ENOENT: dir doesn't exist yet → no campaigns. EPERM/EACCES: dir
    // exists but the runtime sandbox (e.g. Conductor's workspace
    // isolation, macOS TCC on ~/Documents) can't read it. Either way,
    // the right answer is "no LinkedIn campaigns visible" — surfacing
    // the error as a 500 takes down unrelated panels (e.g. /settings).
    if (code === "ENOENT" || code === "EPERM" || code === "EACCES") return [];
    throw err;
  }

  const results = await Promise.all(entries.map(loadCampaign));
  return results
    .filter((c): c is CampaignSummary => c !== null)
    .sort((a, b) => (b.createdAt ?? "").localeCompare(a.createdAt ?? ""));
}

export async function loadCampaign(slug: string): Promise<CampaignSummary | null> {
  const dir = join(env.CAMPAIGNS_DIR, slug);
  const metaFile = join(dir, "meta.json");
  let meta: { slug?: string; vendor?: string | null; createdAt?: string } = {};
  try {
    const raw = await fs.readFile(metaFile, "utf8");
    meta = JSON.parse(raw);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") return null;
  }

  const summary = await readTargets(slug).catch(() => null);
  const hasTemplate = await fileExists(join(dir, "template.md"));
  const hasInstructions = await fileExists(join(dir, "instructions.md"));
  const hasReadme = await fileExists(join(dir, "README.md"));

  return {
    slug,
    dir,
    vendor: meta.vendor ?? null,
    createdAt: meta.createdAt ?? null,
    targetsFile: join(dir, "targets.csv"),
    targetCount: summary?.count ?? 0,
    withProfileUrl: summary?.withProfileUrl ?? 0,
    withEmail: summary?.withEmail ?? 0,
    hasTemplate,
    hasInstructions,
    hasReadme,
  };
}

async function fileExists(p: string): Promise<boolean> {
  try {
    const stat = await fs.stat(p);
    return stat.isFile();
  } catch {
    return false;
  }
}
