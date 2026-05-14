import { sendTelegram } from "@/lib/channels/telegram";
import type { LeadRow } from "./types";

export function formatLeadForTelegram(lead: LeadRow): string {
  const enrichment = lead.enrichmentJson ? safeOrg(lead.enrichmentJson) : "";
  const pct = Math.round(lead.confidence * 100);
  const body = lead.bodyText.length > 240 ? lead.bodyText.slice(0, 240) + "…" : lead.bodyText;
  const draft = lead.draftReply ? `\n\nDraft:\n${lead.draftReply.length > 280 ? lead.draftReply.slice(0, 280) + "…" : lead.draftReply}` : "";
  return [
    `🟢 New ${lead.category} lead (${pct}%)`,
    `From: ${lead.fromName} <${lead.fromEmail}>${enrichment ? ` — ${enrichment}` : ""}`,
    `Subject: ${lead.subject}`,
    "",
    body,
    draft,
    "",
    `→ Open /email to review and send`,
  ].join("\n");
}

function safeOrg(jsonStr: string): string {
  try {
    const obj = JSON.parse(jsonStr) as { organization?: string };
    return obj?.organization ?? "";
  } catch {
    return "";
  }
}

function resolveChatId(): string | null {
  const fromEnv = process.env.OPENCLAW_NOTIFY_CHAT_ID;
  if (fromEnv && fromEnv.trim()) return fromEnv.trim();
  return null;
}

export async function notifyLeadViaTelegram(lead: LeadRow): Promise<void> {
  const chatId = resolveChatId();
  if (!chatId) return; // no chat id configured — graceful degrade, sweep continues
  await sendTelegram({ chatId, text: formatLeadForTelegram(lead) });
}
