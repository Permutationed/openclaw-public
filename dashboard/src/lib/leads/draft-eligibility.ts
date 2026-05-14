import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { LeadRow } from "./types";

const execFileAsync = promisify(execFile);

export interface DraftEligibility {
  ok: boolean;
  reason?: string;
}

function appleScriptString(value: string): string {
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

function appleScriptLeadRecords(leads: LeadRow[]): string {
  return `{${leads
    .map(
      (lead) =>
        `{leadId:${appleScriptString(lead.id)}, messageId:${appleScriptString(
          lead.outlookMessageId,
        )}, targetInbox:${appleScriptString(lead.targetInbox ?? "")}}`,
    )
    .join(", ")}}`;
}

export function __buildDraftEligibilityScriptForTests(leads: LeadRow[]): string {
  return `
tell application "Microsoft Outlook"
  set leadInputs to ${appleScriptLeadRecords(leads)}
  set out to "["
  set firstItem to true
  repeat with leadRec in leadInputs
    set leadIdValue to leadId of leadRec
    set messageIdValue to messageId of leadRec
    set targetInboxValue to targetInbox of leadRec
    set okValue to false
    set reasonValue to "message-not-found"
    try
      set targetAccount to my findAccount(targetInboxValue)
      if targetInboxValue is not "" and targetAccount is missing value then
        set reasonValue to "account-not-found"
      else
        set foundMessage to false
        if targetAccount is missing value then
          set inboxMessages to messages of inbox
        else
          set inboxMessages to messages of inbox of targetAccount
        end if
        repeat with m in inboxMessages
          try
            if (id of m as string) is messageIdValue then
              set foundMessage to true
              set threadIdValue to ""
              try
                set threadIdValue to («class mCId» of m) as string
              end try
              if threadIdValue is "" then
                set okValue to true
                set reasonValue to ""
              else
                set alreadyReplied to false
                try
                  set alreadyReplied to ((«class pRpA» of m) as boolean)
                end try
                if alreadyReplied then
                  set reasonValue to "already-replied"
                else
                  set okValue to true
                  set reasonValue to ""
                end if
              end if
              exit repeat
            end if
          end try
        end repeat
        if not foundMessage then set reasonValue to "message-not-found"
      end if
    on error errMsg
      set okValue to false
      set reasonValue to "check-error:" & errMsg
    end try
    if firstItem then
      set firstItem to false
    else
      set out to out & ","
    end if
    set okJson to "false"
    if okValue then set okJson to "true"
    set out to out & "{\\"leadId\\":\\"" & my jsonEscape(leadIdValue) & "\\",\\"ok\\":" & okJson & ",\\"reason\\":\\"" & my jsonEscape(reasonValue) & "\\"}"
  end repeat
  set out to out & "]"
  return out
end tell

on findAccount(targetEmail)
  if targetEmail is "" then return missing value
  tell application "Microsoft Outlook"
    try
      set accountsList to (exchange accounts as list) & (imap accounts as list) & (pop accounts as list)
      repeat with acct in accountsList
        try
          if ((email address of acct) as string) is targetEmail then return acct
        end try
      end repeat
    end try
  end tell
  return missing value
end findAccount

on jsonEscape(s)
  set s to s as text
  set s to my replaceAll(s, "\\\\", "\\\\\\\\")
  set s to my replaceAll(s, "\\"", "\\\\\\"")
  set s to my replaceAll(s, return, "\\\\n")
  set s to my replaceAll(s, linefeed, "\\\\n")
  set s to my replaceAll(s, tab, "\\\\t")
  return s
end jsonEscape

on replaceAll(s, find, repl)
  set astid to AppleScript's text item delimiters
  set AppleScript's text item delimiters to find
  set parts to text items of s
  set AppleScript's text item delimiters to repl
  set out to parts as text
  set AppleScript's text item delimiters to astid
  return out
end replaceAll
`.trim();
}

export async function checkDraftEligibility(
  leads: LeadRow[],
): Promise<Map<string, DraftEligibility>> {
  const out = new Map<string, DraftEligibility>();
  if (leads.length === 0) return out;

  for (let i = 0; i < leads.length; i += 5) {
    const chunk = leads.slice(i, i + 5);
    try {
      const partial = await runDraftEligibilityChunk(chunk);
      for (const [leadId, value] of partial) out.set(leadId, value);
    } catch (err) {
      for (const lead of chunk) {
        out.set(lead.id, {
          ok: false,
          reason: `check-error:${(err as Error).message}`,
        });
      }
    }
  }

  return out;
}

async function runDraftEligibilityChunk(
  leads: LeadRow[],
): Promise<Map<string, DraftEligibility>> {
  const out = new Map<string, DraftEligibility>();
  const { stdout } = await execFileAsync(
    "/usr/bin/osascript",
    ["-e", __buildDraftEligibilityScriptForTests(leads)],
    { timeout: 45_000, maxBuffer: 1024 * 1024 },
  );
  const parsed = JSON.parse(stdout) as Array<{
    leadId?: unknown;
    ok?: unknown;
    reason?: unknown;
  }>;
  for (const row of parsed) {
    if (typeof row.leadId !== "string") continue;
    out.set(row.leadId, {
      ok: row.ok === true,
      reason: typeof row.reason === "string" ? row.reason : undefined,
    });
  }
  return out;
}
