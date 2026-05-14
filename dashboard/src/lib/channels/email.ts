import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { randomUUID } from "node:crypto";

const execFileAsync = promisify(execFile);
const MAX_BODY_BYTES = 1024 * 1024;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export interface OutlookEmailInput {
  to: string[];
  cc?: string[];
  bcc?: string[];
  subject: string;
  body: string;
  /**
   * Outlook mail account email to send from. When provided, the AppleScript
   * picks the matching account for the message and fails closed if the lookup
   * fails, instead of silently falling back to the default account.
   */
  fromAccount?: string;
}

export interface OutlookEmailPayload {
  to: string[];
  cc: string[];
  bcc: string[];
  subject: string;
  body: string;
  fromAccount?: string;
}

export interface OutlookEmailValidationResult {
  ok: boolean;
  value?: OutlookEmailPayload;
  error?: string;
}

export interface OutlookEmailSendResult {
  ok: boolean;
  messageId?: string;
  error?: string;
}

function rejectControlChars(label: string, value: string, allowWhitespace = false): string | null {
  for (const ch of value) {
    const code = ch.charCodeAt(0);
    if (allowWhitespace && (ch === "\n" || ch === "\r" || ch === "\t")) continue;
    if (code < 32 || code === 127) return `${label} contains control characters`;
  }
  return null;
}

function normalizeEmails(label: string, value: string[] | undefined, required: boolean): {
  emails?: string[];
  error?: string;
} {
  if (!value) {
    if (required) return { error: `${label} required` };
    return { emails: [] };
  }
  if (!Array.isArray(value)) return { error: `${label} must be an array` };
  const emails = value.map((v) => String(v).trim()).filter(Boolean);
  if (required && emails.length === 0) return { error: `${label} required` };
  for (const email of emails) {
    const controlError = rejectControlChars(label, email);
    if (controlError) return { error: controlError };
    if (!EMAIL_RE.test(email)) return { error: `${label} contains invalid email '${email}'` };
  }
  return { emails };
}

export function validateOutlookEmailInput(input: OutlookEmailInput): OutlookEmailValidationResult {
  const to = normalizeEmails("to", input.to, true);
  if (to.error) return { ok: false, error: to.error };
  const cc = normalizeEmails("cc", input.cc, false);
  if (cc.error) return { ok: false, error: cc.error };
  const bcc = normalizeEmails("bcc", input.bcc, false);
  if (bcc.error) return { ok: false, error: bcc.error };

  const subject = String(input.subject ?? "").trim();
  const body = String(input.body ?? "");
  if (!subject) return { ok: false, error: "subject required" };
  if (!body.trim()) return { ok: false, error: "body required" };
  const subjectControl = rejectControlChars("subject", subject);
  if (subjectControl) return { ok: false, error: subjectControl };
  const bodyControl = rejectControlChars("body", body, true);
  if (bodyControl) return { ok: false, error: bodyControl };
  if (Buffer.byteLength(body, "utf8") > MAX_BODY_BYTES) {
    return { ok: false, error: "body exceeds 1 MB" };
  }

  const fromAccount =
    typeof input.fromAccount === "string" && input.fromAccount.trim()
      ? input.fromAccount.trim().toLowerCase()
      : undefined;
  if (fromAccount) {
    if (rejectControlChars("fromAccount", fromAccount)) {
      return { ok: false, error: "fromAccount contains control characters" };
    }
    if (!EMAIL_RE.test(fromAccount)) {
      return { ok: false, error: `fromAccount is not a valid email '${fromAccount}'` };
    }
  }

  return {
    ok: true,
    value: {
      to: to.emails ?? [],
      cc: cc.emails ?? [],
      bcc: bcc.emails ?? [],
      subject,
      body,
      fromAccount,
    },
  };
}

function appleScriptString(value: string): string {
  const parts: string[] = [];
  let current = "";
  const flush = () => {
    if (current.length === 0) return;
    parts.push(`"${current.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`);
    current = "";
  };

  for (const ch of value) {
    if (ch === "\n") {
      flush();
      parts.push("linefeed");
    } else if (ch === "\r") {
      flush();
      parts.push("return");
    } else if (ch === "\t") {
      flush();
      parts.push("tab");
    } else {
      current += ch;
    }
  }
  flush();
  return parts.length ? parts.join(" & ") : '""';
}

function appleScriptList(values: string[]): string {
  return `{${values.map(appleScriptString).join(", ")}}`;
}

/**
 * Build an AppleScript that creates an Outlook draft (without sending).
 * The draft sits in the Drafts folder for the resolved fromAccount and
 * the user can finish/send it from the Outlook UI.
 */
export function __buildSaveDraftScriptForTests(payload: OutlookEmailPayload): string {
  const setSender = payload.fromAccount
    ? `
  set targetEmail to ${appleScriptString(payload.fromAccount)}
  set foundAccount to false
  set accountsList to (exchange accounts as list) & (imap accounts as list) & (pop accounts as list)
  repeat with acct in accountsList
    try
      if (email address of acct as string) is targetEmail then
          set account of theMessage to acct
        set foundAccount to true
        exit repeat
      end if
    end try
  end repeat
  if not foundAccount then
    error ("openclaw-from-account-not-found:" & targetEmail) number 9101
  end if`
    : "";
  return `
tell application "Microsoft Outlook"
  set theMessage to make new outgoing message with properties {subject:${appleScriptString(payload.subject)}, content:${appleScriptString(payload.body)}}
  try${setSender}
    repeat with addr in ${appleScriptList(payload.to)}
      make new recipient at theMessage with properties {email address:{address:(addr as string)}, type:to recipient type}
    end repeat
    repeat with addr in ${appleScriptList(payload.cc)}
      make new recipient at theMessage with properties {email address:{address:(addr as string)}, type:cc recipient type}
    end repeat
    repeat with addr in ${appleScriptList(payload.bcc)}
      make new recipient at theMessage with properties {email address:{address:(addr as string)}, type:bcc recipient type}
    end repeat
    -- Persist the message into Outlook's Drafts folder without sending.
    move theMessage to drafts
    set localMessageId to id of theMessage as string
    return localMessageId
  on error errMsg number errNum
    try
      delete theMessage
    end try
    error errMsg number errNum
  end try
end tell
`.trim();
}

export function __buildSendScriptForTests(payload: OutlookEmailPayload): string {
  // Multi-account: when `fromAccount` is requested, FAIL CLOSED if no
  // matching Outlook account is found. Previously this loop silently fell
  // back to the default account while the UI told the user the reply
  // would come from the requested inbox. Now the AppleScript
  // surfaces a hard error that the calling Node code propagates as
  // `result.ok=false`.
  const setSender = payload.fromAccount
    ? `
  set targetEmail to ${appleScriptString(payload.fromAccount)}
  set foundAccount to false
  set accountsList to (exchange accounts as list) & (imap accounts as list) & (pop accounts as list)
  repeat with acct in accountsList
    try
      if (email address of acct as string) is targetEmail then
          set account of theMessage to acct
        set foundAccount to true
        exit repeat
      end if
    end try
  end repeat
  if not foundAccount then
    error ("openclaw-from-account-not-found:" & targetEmail) number 9101
  end if`
    : "";
  // B-8: wrap account selection + recipient build + send in a try block
  // that deletes the half-constructed outgoing message on any error.
  // Without this, a fromAccount mismatch or send failure left the
  // outgoing message in Outlook's outbox/drafts; each retry created
  // another stranded copy. `delete` runs in its own try so a second
  // failure (e.g. message already gone) doesn't mask the original
  // error number/message returned to Node.
  return `
tell application "Microsoft Outlook"
  set theMessage to make new outgoing message with properties {subject:${appleScriptString(payload.subject)}, content:${appleScriptString(payload.body)}}
  try${setSender}
    repeat with addr in ${appleScriptList(payload.to)}
      make new recipient at theMessage with properties {email address:{address:(addr as string)}, type:to recipient type}
    end repeat
    repeat with addr in ${appleScriptList(payload.cc)}
      make new recipient at theMessage with properties {email address:{address:(addr as string)}, type:cc recipient type}
    end repeat
    repeat with addr in ${appleScriptList(payload.bcc)}
      make new recipient at theMessage with properties {email address:{address:(addr as string)}, type:bcc recipient type}
    end repeat
    set localMessageId to id of theMessage as string
    send theMessage
    return localMessageId
  on error errMsg number errNum
    try
      delete theMessage
    end try
    error errMsg number errNum
  end try
end tell
`.trim();
}

export async function sendViaOutlook(
  input: OutlookEmailInput,
  signal?: AbortSignal,
): Promise<OutlookEmailSendResult> {
  // [BUG_AUDIT #020] Fast-fail if the caller already aborted before we reach
  // the osascript call, so we don't spin up a subprocess that will be killed
  // immediately anyway.
  if (signal?.aborted) {
    return { ok: false, error: "aborted before Outlook send" };
  }
  const validated = validateOutlookEmailInput(input);
  if (!validated.ok || !validated.value) {
    return { ok: false, error: validated.error ?? "invalid email payload" };
  }

  try {
    const { stdout } = await execFileAsync(
      "/usr/bin/osascript",
      ["-e", __buildSendScriptForTests(validated.value)],
      // [BUG_AUDIT #020] Pass signal so the osascript subprocess is killed
      // when the operator stops the pacer worker mid-dispatch.
      { timeout: 30_000, maxBuffer: 1024 * 1024, signal },
    );
    const messageId = stdout.trim() || `outlook-${randomUUID()}`;
    // Phase 4.2: emit audit-event landmark.
    try {
      const { appendEvent } = await import("@/server/audit");
      appendEvent({
        ts: Date.now(),
        kind: "email.queue",
        what: `Outlook send → ${validated.value.to.join(", ")}`,
        actor: "claw",
        meta: { subject: validated.value.subject, messageId },
      });
    } catch {
      /* audit failure must not break the send */
    }
    return { ok: true, messageId };
  } catch (err) {
    return { ok: false, error: (err as Error).message };
  }
}

/**
 * Persist an outgoing message to Outlook's Drafts folder without sending.
 * Same validation contract as `sendViaOutlook`. The user can open the
 * draft in Outlook to finish editing or send manually.
 */
export async function saveDraftViaOutlook(input: OutlookEmailInput): Promise<OutlookEmailSendResult> {
  const validated = validateOutlookEmailInput(input);
  if (!validated.ok || !validated.value) {
    return { ok: false, error: validated.error ?? "invalid email payload" };
  }

  try {
    const { stdout } = await execFileAsync(
      "/usr/bin/osascript",
      ["-e", __buildSaveDraftScriptForTests(validated.value)],
      { timeout: 30_000, maxBuffer: 1024 * 1024 },
    );
    const messageId = stdout.trim() || `outlook-draft-${randomUUID()}`;
    try {
      const { appendEvent } = await import("@/server/audit");
      appendEvent({
        ts: Date.now(),
        kind: "email.draft.saved",
        what: `Outlook draft saved → ${validated.value.to.join(", ")}`,
        actor: "user",
        meta: { subject: validated.value.subject, messageId },
      });
    } catch {
      /* audit failure must not break the save */
    }
    return { ok: true, messageId };
  } catch (err) {
    return { ok: false, error: (err as Error).message };
  }
}
