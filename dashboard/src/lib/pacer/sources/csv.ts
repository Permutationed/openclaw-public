import { parseTargetsCsv, type TargetRow } from "@/lib/campaigns/targets";
import { enqueueIfNew, type QueueItem } from "@/lib/pacer/queue";
import { patchPacer, type ChannelKey } from "@/lib/pacer/settings";

export interface ImportCsvResult {
  enqueued: number;
  skipped: number;
  totalRows: number;
}

/**
 * Parse a CSV (TARGETS_HEADER format: name,profile_url,email,first_message)
 * and enqueue one outbound item per row for the channel.
 *
 * Idempotent on the channel-specific recipient: re-importing the same CSV
 * won't double-queue the same person.
 */
export async function importCsv(
  channel: ChannelKey,
  csvText: string,
  opts: { lastImportPath?: string } = {},
): Promise<ImportCsvResult> {
  const { rows } = parseTargetsCsv(csvText);
  let enqueued = 0;
  let skipped = 0;
  for (const row of rows) {
    const recipient = pickRecipient(channel, row);
    if (!recipient) {
      skipped += 1;
      continue;
    }
    const sourceRef = `csv:${recipient.toLowerCase()}`;
    const item: QueueItem | null = await enqueueIfNew(channel, {
      recipient,
      body: row.first_message || "",
      subject: row.extra.subject || undefined,
      sourceRef,
    });
    if (item) enqueued += 1;
    else skipped += 1;
  }
  if (opts.lastImportPath) {
    void patchPacer(channel, {
      source: { kind: "csv", lastImportPath: opts.lastImportPath },
    }).catch(() => undefined);
  }
  return { enqueued, skipped, totalRows: rows.length };
}

function pickRecipient(channel: ChannelKey, row: TargetRow): string {
  if (channel === "email") return row.email.trim();
  if (channel === "linkedin") return row.profile_url.trim() || row.email.trim();
  if (channel === "x") {
    const handle = (row.extra?.handle || row.extra?.username || "").toString().trim();
    return handle || row.profile_url.trim();
  }
  return row.email.trim();
}
