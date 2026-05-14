import { join } from "node:path";
import { env } from "@/lib/env";
import { atomicWriteJson } from "@/lib/file-lock";

export type EmailOutboxAudit = {
  from: string;
  to: string[];
  cc: string[];
  bcc: string[];
  subject: string;
  body: string;
  messageId: string;
  timestamp: string;
  channel: "email";
  vendor: "outlook-applescript";
};

function safeAuditName(timestamp: string, messageId: string): string {
  const safeTimestamp = timestamp.replace(/[^A-Za-z0-9._-]/g, "_");
  const safeMessageId = messageId.replace(/[^A-Za-z0-9._-]/g, "_");
  return `${safeTimestamp}-${safeMessageId}.json`;
}

export async function writeEmailOutboxAudit(input: {
  to: string[];
  cc?: string[];
  bcc?: string[];
  subject: string;
  body: string;
  messageId: string;
  timestamp?: string;
  from?: string;
}): Promise<EmailOutboxAudit> {
  const timestamp = input.timestamp ?? new Date().toISOString();
  const audit: EmailOutboxAudit = {
    from: input.from ?? "Microsoft Outlook",
    to: input.to,
    cc: input.cc ?? [],
    bcc: input.bcc ?? [],
    subject: input.subject,
    body: input.body,
    messageId: input.messageId,
    timestamp,
    channel: "email",
    vendor: "outlook-applescript",
  };
  await atomicWriteJson(
    join(env.RUNS_DIR, "email-outbox", safeAuditName(timestamp, input.messageId)),
    audit,
  );
  return audit;
}
