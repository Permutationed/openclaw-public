import { promises as fs } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { env } from "@/lib/env";
import { withLock, writeFileAtomic } from "@/lib/x/locks";

export interface PostTopic {
  id: string;
  topic: string;
  createdAt: string;
  usedAt?: string;
}

function topicsPath(): string {
  return join(env.HOME, ".openclaw", "dashboard", "channels", "x", "post-topics.jsonl");
}

const LOCK_KEY = "x-post-topics";

async function readAll(): Promise<PostTopic[]> {
  try {
    const raw = await fs.readFile(topicsPath(), "utf8");
    if (!raw.trim()) return [];
    return raw
      .split(/\r?\n/)
      .filter((l) => l.trim())
      .map((line) => {
        try {
          return JSON.parse(line) as PostTopic;
        } catch {
          return null;
        }
      })
      .filter((x): x is PostTopic => x !== null);
  } catch {
    return [];
  }
}

async function writeAll(items: PostTopic[]): Promise<void> {
  const data = items.map((i) => JSON.stringify(i)).join("\n") + (items.length ? "\n" : "");
  await writeFileAtomic(topicsPath(), data);
}

export async function appendTopic(topic: string): Promise<PostTopic> {
  return withLock(LOCK_KEY, async () => {
    const item: PostTopic = {
      id: randomUUID(),
      topic,
      createdAt: new Date().toISOString(),
    };
    const all = await readAll();
    // de-dup: if same trimmed topic is already present (used or not), skip new entry
    const trimmed = topic.trim().toLowerCase();
    const existing = all.find((t) => t.topic.trim().toLowerCase() === trimmed);
    if (existing) return existing;
    all.push(item);
    await writeAll(all);
    return item;
  });
}

/**
 * Pop the oldest unused topic atomically. Two concurrent callers will not
 * both receive the same fresh topic.
 */
export async function nextTopic(): Promise<PostTopic | null> {
  return withLock(LOCK_KEY, async () => {
    const all = await readAll();
    const fresh = all.find((t) => !t.usedAt);
    if (!fresh) return null;
    fresh.usedAt = new Date().toISOString();
    await writeAll(all);
    return fresh;
  });
}

export async function listTopics(): Promise<PostTopic[]> {
  return readAll();
}
