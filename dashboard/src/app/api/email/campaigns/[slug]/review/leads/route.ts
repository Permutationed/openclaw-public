/**
 * /api/email/campaigns/[slug]/review/leads
 *
 * POST → body {emails: string[], action: "queue"} → bulk-tag selected
 *        responders into a per-campaign follow-up queue.
 *
 * The queue is stored at:
 *   ~/.openclaw/dashboard/email/campaigns/<slug>/.followup-queue.jsonl
 *
 * Each line is `{email, queuedAt, queuedBy: "review-page"}`. Future iteration
 * can wire this into the outbound pacer; for v1 it serves as a
 * per-campaign worklist the user can act on.
 *
 * v1 deliberately does NOT support `action: "draft"` — the per-row
 * "Draft follow-up" button uses the existing `/api/email/draft-maker`
 * route, which is the right surface for one-at-a-time drafting.
 */

import { NextResponse } from "next/server";
import { promises as fs } from "node:fs";
import { join } from "node:path";
import { withRouteAuth } from "@/lib/route-auth";
import { withFileLock } from "@/lib/file-lock";
import { assertSafeSlug, campaignDir, getCampaign } from "@/lib/email/campaigns";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

interface Ctx {
  params: Promise<{ slug: string }> | { slug: string };
}

async function readSlug(ctx: Ctx): Promise<string> {
  const params = await ctx.params;
  return params.slug;
}

function validateSlug(slug: string): NextResponse | null {
  if (!slug) return NextResponse.json({ error: "slug required" }, { status: 400 });
  try {
    assertSafeSlug(slug);
  } catch (err) {
    return NextResponse.json(
      { error: `invalid slug: ${(err as Error).message}` },
      { status: 400 },
    );
  }
  return null;
}

interface QueueBody {
  emails?: unknown;
  action?: unknown;
}

function parseEmails(v: unknown): string[] | null {
  if (!Array.isArray(v)) return null;
  const out: string[] = [];
  for (const x of v) {
    if (typeof x !== "string") return null;
    const t = x.trim();
    if (!t) continue;
    out.push(t);
  }
  return out;
}

export const POST = withRouteAuth<Ctx>(async (req, ctx) => {
  const slug = await readSlug(ctx);
  const bad = validateSlug(slug);
  if (bad) return bad;

  let raw: QueueBody;
  try {
    raw = (await req.json()) as QueueBody;
  } catch {
    return NextResponse.json({ error: "invalid JSON" }, { status: 400 });
  }
  const action = typeof raw.action === "string" ? raw.action : "";
  if (action !== "queue") {
    return NextResponse.json(
      { error: "unsupported action — only 'queue' is supported in v1" },
      { status: 400 },
    );
  }

  const emails = parseEmails(raw.emails);
  if (!emails || emails.length === 0) {
    return NextResponse.json({ error: "emails[] required" }, { status: 400 });
  }

  const exists = await getCampaign(slug);
  if (!exists) return NextResponse.json({ error: "not found" }, { status: 404 });

  // Validate every email belongs to this campaign's roster — prevents an
  // attacker who got past auth from injecting arbitrary addresses into
  // an unrelated campaign's queue.
  const rosterEmails = new Set(exists.roster.map((r) => r.email.toLowerCase()));
  const invalid = emails.filter((e) => !rosterEmails.has(e.toLowerCase()));
  if (invalid.length > 0) {
    return NextResponse.json(
      { error: `emails not in campaign roster: ${invalid.slice(0, 5).join(", ")}` },
      { status: 400 },
    );
  }

  const queuePath = join(campaignDir(slug), ".followup-queue.jsonl");
  const now = new Date().toISOString();
  try {
    await fs.mkdir(campaignDir(slug), { recursive: true });
    // BUG_AUDIT #076: previously the read-dedupe-append sequence held no
    // lock around the read+append combo. Two concurrent POSTs could
    // both observe an absent email and both append it. Wrap the entire
    // sequence in a per-path mutex so dedupe is observable across
    // concurrent requests.
    return await withFileLock(queuePath, async () => {
      // A#8: dedupe in-request and against any pre-existing queue entries.
      // Email comparison is case-insensitive (gmail-style canonicalization
      // would be safer, but case-fold matches what the roster validator
      // above does, so they stay consistent).
      const alreadyQueued = await readQueuedEmails(queuePath);
      const inRequest = new Set<string>();
      let appended = 0;
      let skippedDuplicate = 0;
      for (const email of emails) {
        const key = email.toLowerCase();
        if (inRequest.has(key)) {
          skippedDuplicate += 1;
          continue;
        }
        inRequest.add(key);
        if (alreadyQueued.has(key)) {
          skippedDuplicate += 1;
          continue;
        }
        // BUG_AUDIT #076 + rescue follow-up: must NOT call appendJsonlLine
        // here — that helper itself acquires withFileLock(queuePath), which
        // is the same path we're already holding above. Two lock acquisitions
        // on the same key from the same async context deadlock. Append the
        // raw line directly under the outer lock.
        await fs.appendFile(
          queuePath,
          JSON.stringify({ email, queuedAt: now, queuedBy: "review-page" }) + "\n",
          "utf8",
        );
        appended += 1;
      }
      return NextResponse.json({
        queued: appended,
        skippedDuplicate,
      });
    });
  } catch (err) {
    // BUG_AUDIT #076: log details, return generic public error
    const msg = (err as Error).message ?? "failed";
    console.warn(`[email/campaigns/${slug}/review/leads] queue failed:`, msg);
    return NextResponse.json({ error: "follow-up queue update failed" }, { status: 500 });
  }
});

/**
 * Read the existing follow-up queue and return the lower-cased set of
 * email addresses already present. Treats ENOENT as an empty queue.
 * Malformed lines are skipped (matches the JSONL append's tolerance).
 */
async function readQueuedEmails(queuePath: string): Promise<Set<string>> {
  let raw: string;
  try {
    raw = await fs.readFile(queuePath, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return new Set();
    throw err;
  }
  const out = new Set<string>();
  for (const line of raw.split("\n")) {
    const t = line.trim();
    if (!t) continue;
    try {
      const obj = JSON.parse(t) as { email?: unknown };
      if (typeof obj.email === "string" && obj.email) {
        out.add(obj.email.toLowerCase());
      }
    } catch {
      /* skip malformed line */
    }
  }
  return out;
}
