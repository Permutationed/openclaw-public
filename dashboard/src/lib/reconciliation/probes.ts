import { access, constants } from "node:fs/promises";
import { join } from "node:path";
import { env } from "@/lib/env";
import { readTranscriptsSince } from "@/lib/granola/local-db";
import { openLeadsDb } from "@/lib/leads/db";

export async function granolaProbe(
  _readTranscripts: typeof readTranscriptsSince = readTranscriptsSince,
): Promise<boolean> {
  try {
    const since = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString();
    await _readTranscripts(since);
    return true;
  } catch {
    return false;
  }
}

export async function granolaTranscriptsCountLast24h(
  _readTranscripts: typeof readTranscriptsSince = readTranscriptsSince,
): Promise<number> {
  try {
    const since = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
    const transcripts = await _readTranscripts(since);
    return transcripts.length;
  } catch {
    return 0;
  }
}

export async function claudeBinProbe(claudeBin: string = env.CLAUDE_BIN): Promise<boolean> {
  try {
    await access(claudeBin, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export async function leadsLast24hCount(dbPath?: string): Promise<number> {
  const path_ = dbPath ?? join(env.HOME, ".openclaw", "dashboard", "leads.sqlite");
  try {
    const db = openLeadsDb(path_);
    try {
      const cutoff = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
      const leads = db.listLeads({ limit: 1000 });
      return leads.filter((l) => l.receivedAt >= cutoff).length;
    } finally {
      db.close();
    }
  } catch {
    return 0;
  }
}
