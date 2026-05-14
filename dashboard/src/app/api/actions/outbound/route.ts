import { NextResponse } from "next/server";
import { randomUUID } from "node:crypto";
import { mkdir, writeFile, appendFile } from "node:fs/promises";
import { join } from "node:path";
import { env } from "@/lib/env";
import { slugify } from "@/lib/utils";
import { ensureBooted } from "@/server/boot";
import { withRouteAuth } from "@/lib/route-auth";
import { boundedJsonBody } from "@/lib/route-helpers";

export const runtime = "nodejs";

// BUG_AUDIT #006: 256KB cap on the inbound body. Outbound campaign
// creates carry a `template`, `instructions`, and (in draft mode) a
// `payload.text` — all human-authored copy that comfortably fits in
// 256KB. The cap stops a single caller from buffering MB-scale
// payloads before any campaign-dir / vendor validation runs.
const MAX_OUTBOUND_BODY = 256 * 1024;

const ALLOWED_VENDORS = new Set([
  "none",
  "heyreach",
  "phantombuster",
  "expandi",
  "lagrowthmachine",
  "lemlist",
]);

function buildReadme(slug: string, dir: string): string {
  return `# Campaign: ${slug}

Drop your contacts into \`targets.csv\` (in this directory) — one row per LinkedIn profile.

## CSV format

Header (already written for you):

\`\`\`
name,profile_url,email,company,title,first_message
\`\`\`

- **name** — recommended. Used by personalization templates.
- **profile_url** — required. Full LinkedIn URL: \`https://linkedin.com/in/handle\`.
- **email** — optional. Leave blank to enrich via email-finder. Filled = skip enrichment.
- **company** / **title** — optional. Used as merge fields in templates.
- **first_message** — optional. Leave blank to draft from \`template.md\`. Filled = use as-is.

Extra columns (e.g. \`company\`, \`title\`) are preserved and exposed to the drafter as merge fields.

## Files

- \`targets.csv\` — your contact list (this is the drop-in)
- \`template.md\` — message template, supports \`{{name}}\` style merge fields
- \`instructions.md\` — campaign direction, audience, constraints, and follow-up rules
- \`queue.csv\` — populated by the sender as it drips
- \`sent.log\` — audit trail
- \`meta.json\` — campaign config

## Path

\`${dir}\`
`;
}

async function queueLocalDraft(body: {
  channel?: unknown;
  mode?: unknown;
  payload?: unknown;
}): Promise<NextResponse | null> {
  if (body.mode !== "draft") return null;
  const channel = typeof body.channel === "string" ? body.channel : "";
  if (!channel) {
    return NextResponse.json({ error: "channel required for draft mode" }, { status: 400 });
  }
  const payload =
    body.payload && typeof body.payload === "object"
      ? (body.payload as Record<string, unknown>)
      : {};
  const text = typeof payload.text === "string" ? payload.text : "";
  if (!text.trim()) {
    return NextResponse.json({ error: "payload.text required for draft mode" }, { status: 400 });
  }
  const draft = {
    id: randomUUID(),
    channel,
    mode: "draft",
    payload: { text },
    createdAt: new Date().toISOString(),
  };
  const dir = join(env.OPENCLAW_DIR, "dashboard", "actions");
  await mkdir(dir, { recursive: true });
  await appendFile(join(dir, "outbound-drafts.jsonl"), JSON.stringify(draft) + "\n", "utf8");
  return NextResponse.json({ ok: true, draftId: draft.id, queued: true, draft });
}

export const POST = withRouteAuth(async (req) => {
  try {
    await ensureBooted();
  } catch (err) {
    return NextResponse.json(
      { error: String((err as Error)?.message ?? err) },
      { status: 500 },
    );
  }

  const parsed = await boundedJsonBody<{
    slug?: string;
    template?: string;
    instructions?: string;
    vendor?: string;
    channel?: unknown;
    mode?: unknown;
    payload?: unknown;
  }>(req, MAX_OUTBOUND_BODY);
  if (!parsed.ok) {
    return NextResponse.json({ error: parsed.error }, { status: parsed.status });
  }
  const body = parsed.body;
  const draftResponse = await queueLocalDraft(body);
  if (draftResponse) return draftResponse;

  const rawSlug = body?.slug;
  if (!rawSlug || typeof rawSlug !== "string") {
    return NextResponse.json({ error: "slug required" }, { status: 400 });
  }
  const slug = slugify(rawSlug);
  if (!slug) {
    return NextResponse.json({ error: "invalid slug" }, { status: 400 });
  }
  const vendor =
    body?.vendor && ALLOWED_VENDORS.has(body.vendor) ? body.vendor : "none";
  const template = body?.template ?? "";
  const instructions = body?.instructions ?? "";

  const dir = join(env.CAMPAIGNS_DIR, slug);
  // Atomic claim: mkdir non-recursive → throws EEXIST if another caller
  // already created the dir between two concurrent POSTs. The previous
  // exists()-then-mkdir TOCTOU let two simultaneous requests with the same
  // slug both pass the check and silently overwrite each other's
  // template.md/meta.json.
  try {
    await mkdir(env.CAMPAIGNS_DIR, { recursive: true });
    await mkdir(dir);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "EEXIST") {
      return NextResponse.json(
        { error: `campaign '${slug}' already exists`, path: dir },
        { status: 409 },
      );
    }
    return NextResponse.json(
      { error: String((err as Error)?.message ?? err) },
      { status: 500 },
    );
  }
  try {
    await writeFile(join(dir, "template.md"), template, "utf8");
    await writeFile(join(dir, "instructions.md"), instructions, "utf8");
    await writeFile(
      join(dir, "targets.csv"),
      "name,profile_url,email,company,title,first_message\n",
      "utf8",
    );
    await writeFile(join(dir, "queue.csv"), "", "utf8");
    await writeFile(join(dir, "sent.log"), "", "utf8");
    await writeFile(
      join(dir, "meta.json"),
      JSON.stringify(
        {
          slug,
          vendor: vendor === "none" ? null : vendor,
          createdAt: new Date().toISOString(),
        },
        null,
        2,
      ),
      "utf8",
    );
    await writeFile(join(dir, "README.md"), buildReadme(slug, dir), "utf8");
    return NextResponse.json({ path: dir, slug });
  } catch (err) {
    return NextResponse.json(
      { error: String((err as Error)?.message ?? err) },
      { status: 500 },
    );
  }
});
