import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createHash } from "node:crypto";
import type { InboxMessage } from "./types";

const execFileAsync = promisify(execFile);

export const MAX_BODY_BYTES = 32_000;
export const DEFAULT_LIMIT = 30;

/**
 * Compare two ISO-8601 timestamp strings as real instants (via Date.parse)
 * rather than lexicographically. Returns true if `candidate` is strictly
 * later than `current`. Returns false when either value is not a valid date
 * so callers don't have to guard against NaN comparisons.
 *
 * Fixes BUG_AUDIT #018: cursors with non-UTC timezone suffixes
 * (e.g. "-07:00") sort incorrectly when compared as raw strings.
 */
export function isNewerCursor(candidate: string, current: string): boolean {
  const a = Date.parse(candidate);
  const b = Date.parse(current);
  if (Number.isNaN(a) || Number.isNaN(b)) return false;
  return a > b;
}
// Hard cap on stdout we will JSON.parse. execFile already has a maxBuffer
// of 16 MB; we cap parser input slightly below that. Without this, a
// pathological stdout could exhaust V8 string memory before parse begins.
export const MAX_STDOUT_BYTES = 8 * 1024 * 1024;

const HTML_TAG = /<[^>]+>/g;
const ENTITIES: Record<string, string> = {
  "&nbsp;": " ", "&amp;": "&", "&lt;": "<", "&gt;": ">",
  "&quot;": '"', "&#39;": "'", "&apos;": "'",
};
const ZERO_WIDTH = /[​‌‍﻿]/g;

export function sanitizeBody(raw: string): string {
  let s = String(raw ?? "");
  s = s.replace(/\r\n/g, "\n");
  s = s.replace(HTML_TAG, "");
  s = s.replace(/&[a-z#0-9]+;/gi, (m) => ENTITIES[m] ?? m);
  s = s.replace(ZERO_WIDTH, "");
  if (s.length > MAX_BODY_BYTES) s = s.slice(0, MAX_BODY_BYTES);
  return s;
}

interface RawInboxItem {
  id?: unknown;
  threadId?: unknown;
  receivedAt?: unknown;
  fromName?: unknown;
  fromEmail?: unknown;
  toEmails?: unknown;
  subject?: unknown;
  bodyText?: unknown;
  targetInbox?: unknown;
  hasLaterOutbound?: unknown;
}

export function parseInboxJson(stdout: string): InboxMessage[] {
  if (stdout.length > MAX_STDOUT_BYTES) {
    throw new Error(`inbox stdout too large (${stdout.length} > ${MAX_STDOUT_BYTES})`);
  }
  const data: unknown = JSON.parse(stdout);
  if (!Array.isArray(data)) throw new Error("expected array from osascript");
  const out: InboxMessage[] = [];
  for (const r0 of data) {
    const r = r0 as RawInboxItem;
    if (typeof r.id !== "string") continue;
    if (typeof r.receivedAt !== "string") continue;
    if (typeof r.fromEmail !== "string") continue;
    if (typeof r.subject !== "string") continue;
    if (typeof r.bodyText !== "string") continue;
    out.push({
      outlookMessageId: r.id,
      outlookThreadId: typeof r.threadId === "string" ? r.threadId : null,
      receivedAt: r.receivedAt,
      fromName: typeof r.fromName === "string" ? r.fromName : "",
      fromEmail: r.fromEmail.toLowerCase(),
      toEmails: Array.isArray(r.toEmails) ? r.toEmails.filter((x): x is string => typeof x === "string") : [],
      subject: r.subject,
      bodyText: sanitizeBody(r.bodyText),
      targetInbox:
        typeof r.targetInbox === "string" ? r.targetInbox.toLowerCase() : "",
      hasLaterOutbound: r.hasLaterOutbound === true,
    });
  }
  return out;
}

export interface ReadInboxOpts {
  sinceIso?: string | null;
  limit?: number;
  timeoutMs?: number;
}

export function __buildReaderScriptForTests(sinceIso: string | null, limit: number): string {
  const since = sinceIso ?? "1970-01-01T00:00:00Z";
  const lim = Math.max(1, Math.min(limit, 200));
  // Strip everything except the YYYY-MM-DDTHH:MM:SS prefix — keeps the
  // string safe to embed in AppleScript and avoids fractional-second / TZ
  // suffixes that the locale-independent parser doesn't need.
  const safeSince = since.replace(/[^0-9T:\-]/g, "").slice(0, 19);
  return `tell application "Microsoft Outlook"
  set pivot to my isoToPivot("${safeSince}")
  set takeCount to ${lim}
  set firstItem to true
  set out to "["
  -- Try per-account iteration first (multi-account leads). If the account
  -- query throws (older Outlook builds, broken Exchange profile, etc.) OR
  -- returns 0 accounts, fall back to the unified messages-of-inbox view
  -- so the sweep still produces SOMETHING instead of 500-ing the route.
  set accountsList to {}
  try
    set accountsList to (exchange accounts as list) & (imap accounts as list) & (pop accounts as list)
  on error acctEnumErr
    log "openclaw inbox: account enum failed — " & acctEnumErr
    set accountsList to {}
  end try

  if (count of accountsList) = 0 then
    -- Single-inbox fallback (legacy behavior). Inlined because AppleScript
    -- handlers don't share lexical scope with the calling block.
    set seen to 0
    try
      set msgs to (messages of inbox whose time received is greater than or equal to pivot)
      repeat with m in msgs
        if seen ≥ takeCount then exit repeat
        try
          set rcv to time received of m
          -- Skip individual bad messages (missing/epoch time-received)
          -- instead of aborting the whole sweep on a single bad date.
          if rcv ≥ pivot then
            set msgId to id of m as string
            set threadIdValue to ""
            try
              set threadIdValue to («class mCId» of m) as string
            end try
            set subj to subject of m
            if subj is missing value then set subj to ""
            set bodyText to plain text content of m
            if bodyText is missing value then set bodyText to ""
            -- BUG-A2-6: truncate inside AppleScript so a multi-MB body
            -- never reaches the 16 MB osascript stdout buffer. 32 KB
            -- matches MAX_BODY_BYTES on the JS side (sanitizeBody
            -- enforces the same cap as defense-in-depth).
            if (length of bodyText) > 32000 then
              set bodyText to (text 1 thru 32000 of bodyText)
            end if
            set sndr to sender of m
            set fromName to ""
            set fromEmail to ""
            try
              set fromName to name of sndr
            end try
            try
              set fromEmail to address of sndr
            end try
            set rcvIso to my isoFromDate(rcv)
            set toList to ""
            try
              set toRecips to to recipients of m
              set toFirst to true
              repeat with tr in toRecips
                if toFirst then
                  set toFirst to false
                else
                  set toList to toList & ","
                end if
                set toList to toList & "\\"" & my jsonEscape(address of tr) & "\\""
              end repeat
            end try
            set threadJson to "null"
            if threadIdValue is not "" then set threadJson to "\\"" & my jsonEscape(threadIdValue) & "\\""
            set hasLaterOutboundJson to "false"
            try
              if ((«class pRpA» of m) as boolean) then set hasLaterOutboundJson to "true"
            end try
            set itemJson to "{\\"id\\":\\"" & my jsonEscape(msgId) & "\\",\\"threadId\\":" & threadJson & ",\\"receivedAt\\":\\"" & rcvIso & "\\",\\"fromName\\":\\"" & my jsonEscape(fromName) & "\\",\\"fromEmail\\":\\"" & my jsonEscape(fromEmail) & "\\",\\"toEmails\\":[" & toList & "],\\"subject\\":\\"" & my jsonEscape(subj) & "\\",\\"bodyText\\":\\"" & my jsonEscape(bodyText) & "\\",\\"targetInbox\\":\\"\\",\\"hasLaterOutbound\\":" & hasLaterOutboundJson & "}"
            if firstItem then
              set firstItem to false
            else
              set out to out & ","
            end if
            set out to out & itemJson
            set seen to seen + 1
          end if
        on error errMsg
          -- skip individual broken message
        end try
      end repeat
    on error fallbackErr
      log "openclaw inbox: single-inbox fallback failed — " & fallbackErr
    end try
  else
    repeat with acct in accountsList
      set acctEmail to ""
      try
        set acctEmail to email address of acct as string
      end try
      set seen to 0
      try
        set msgs to (messages of inbox of acct whose time received is greater than or equal to pivot)
        repeat with m in msgs
          if seen ≥ takeCount then exit repeat
          try
            set rcv to time received of m
            -- Skip individual bad messages so a malformed date doesn't
            -- drop newer ones.
            if rcv ≥ pivot then
              set msgId to id of m as string
              set threadIdValue to ""
              try
                set threadIdValue to («class mCId» of m) as string
              end try
              set subj to subject of m
              if subj is missing value then set subj to ""
              set bodyText to plain text content of m
              if bodyText is missing value then set bodyText to ""
              if (length of bodyText) > 32000 then
                set bodyText to (text 1 thru 32000 of bodyText)
              end if
              set sndr to sender of m
              set fromName to ""
              set fromEmail to ""
              try
                set fromName to name of sndr
              end try
              try
                set fromEmail to address of sndr
              end try
              set rcvIso to my isoFromDate(rcv)
              set toList to ""
              try
                set toRecips to to recipients of m
                set toFirst to true
                repeat with tr in toRecips
                  if toFirst then
                    set toFirst to false
                  else
                    set toList to toList & ","
                  end if
                  set toList to toList & "\\"" & my jsonEscape(address of tr) & "\\""
                end repeat
              end try
              set threadJson to "null"
              if threadIdValue is not "" then set threadJson to "\\"" & my jsonEscape(threadIdValue) & "\\""
              set hasLaterOutboundJson to "false"
              try
                if ((«class pRpA» of m) as boolean) then set hasLaterOutboundJson to "true"
              end try
              set itemJson to "{\\"id\\":\\"" & my jsonEscape(msgId) & "\\",\\"threadId\\":" & threadJson & ",\\"receivedAt\\":\\"" & rcvIso & "\\",\\"fromName\\":\\"" & my jsonEscape(fromName) & "\\",\\"fromEmail\\":\\"" & my jsonEscape(fromEmail) & "\\",\\"toEmails\\":[" & toList & "],\\"subject\\":\\"" & my jsonEscape(subj) & "\\",\\"bodyText\\":\\"" & my jsonEscape(bodyText) & "\\",\\"targetInbox\\":\\"" & my jsonEscape(acctEmail) & "\\",\\"hasLaterOutbound\\":" & hasLaterOutboundJson & "}"
              if firstItem then
                set firstItem to false
              else
                set out to out & ","
              end if
              set out to out & itemJson
              set seen to seen + 1
            end if
          on error errMsg
            -- skip individual broken message
          end try
        end repeat
      on error acctErr
        log "openclaw inbox: skipping account " & acctEmail & " — " & acctErr
      end try
    end repeat
  end if
  set out to out & "]"
  return out
end tell

on isoFromDate(d)
  -- B-3: emit the LOCAL clock with the correct UTC offset (e.g.
  -- "2026-05-04T09:00:00-07:00") instead of suffixing bare "Z" to local
  -- components. Previously a 09:00 PT message was emitted as 09:00Z,
  -- shifting UI ordering / recency by the local offset. AppleScript
  -- dates have no zone metadata; we derive the offset from the
  -- (time to GMT) property (seconds local-ahead-of-UTC).
  set y to year of d as integer
  set m to month of d as integer
  set day_ to day of d as integer
  set hh to hours of d as integer
  set mm to minutes of d as integer
  set ss to seconds of d as integer
  set offsetSec to (time to GMT)
  set offsetSign to "+"
  if offsetSec < 0 then
    set offsetSign to "-"
    set offsetSec to -offsetSec
  end if
  set offsetH to offsetSec div 3600
  set offsetM to (offsetSec - offsetH * 3600) div 60
  set offsetStr to offsetSign & (text -2 thru -1 of ("00" & offsetH)) & ":" & (text -2 thru -1 of ("00" & offsetM))
  return (text -4 thru -1 of ("0000" & y)) & "-" & (text -2 thru -1 of ("00" & m)) & "-" & (text -2 thru -1 of ("00" & day_)) & "T" & (text -2 thru -1 of ("00" & hh)) & ":" & (text -2 thru -1 of ("00" & mm)) & ":" & (text -2 thru -1 of ("00" & ss)) & offsetStr
end isoFromDate

on isoToPivot(iso)
  -- Locale-independent ISO-8601 parser for "YYYY-MM-DDTHH:MM:SS".
  -- Works in any AppleScript locale because we never call (date "...").
  -- Order matters: set day=1 BEFORE month to avoid e.g. Feb-31 overflow
  -- when current date is on day 31.
  set d to (current date)
  set year of d to (text 1 thru 4 of iso) as integer
  set day of d to 1
  set month of d to (text 6 thru 7 of iso) as integer
  set day of d to (text 9 thru 10 of iso) as integer
  set hours of d to (text 12 thru 13 of iso) as integer
  set minutes of d to (text 15 thru 16 of iso) as integer
  set seconds of d to (text 18 thru 19 of iso) as integer
  -- B-6: the watermark we receive is a UTC ISO string with the timezone
  -- suffix already stripped, but the field setters above interpret
  -- those values against the LOCAL clock. On a machine in UTC-7 PDT,
  -- "16:00:00" lands at 23:00:00Z instead of the intended 16:00:00Z,
  -- shifting the sweep window by the local UTC offset and creating
  -- hour-long gaps in lead capture. Compensate by adding (time to GMT)
  -- (seconds local-ahead-of-UTC, negative in the western hemisphere)
  -- so the absolute instant matches the UTC fields we were given.
  set d to d + (time to GMT)
  return d
end isoToPivot

on jsonEscape(s)
  -- BUG-A2-5: previously escaped only quote/backslash/CR/LF/tab. JSON
  -- forbids all of U+0000..U+001F unescaped, so a NUL/backspace/form-feed
  -- in a subject or body produced invalid JSON and the whole sweep
  -- failed. Strip the remaining control chars (1..8, 11, 12, 14..31)
  -- which are extremely rare in legitimate mail and not worth preserving.
  set s to s as text
  set s to my replaceAll(s, "\\\\", "\\\\\\\\")
  set s to my replaceAll(s, "\\"", "\\\\\\"")
  set s to my replaceAll(s, return, "\\\\n")
  set s to my replaceAll(s, linefeed, "\\\\n")
  set s to my replaceAll(s, tab, "\\\\t")
  -- Strip remaining control characters by ASCII code so we don't have to
  -- enumerate every glyph literally (AppleScript-safe loop).
  set out to ""
  repeat with i from 1 to length of s
    set ch to character i of s
    set code to id of ch
    if (code is greater than 31) or (code is 9) or (code is 10) or (code is 13) then
      set out to out & ch
    end if
  end repeat
  return out
end jsonEscape

on replaceAll(s, find, repl)
  set astid to AppleScript's text item delimiters
  set AppleScript's text item delimiters to find
  set parts to text items of s
  set AppleScript's text item delimiters to repl
  set out to parts as text
  set AppleScript's text item delimiters to astid
  return out
end replaceAll`;
}

export async function readInbox(opts: ReadInboxOpts = {}): Promise<InboxMessage[]> {
  const script = __buildReaderScriptForTests(opts.sinceIso ?? null, opts.limit ?? DEFAULT_LIMIT);
  const { stdout } = await execFileAsync("/usr/bin/osascript", ["-e", script], {
    timeout: opts.timeoutMs ?? 30_000,
    maxBuffer: 16 * 1024 * 1024,
  });
  return parseInboxJson(stdout);
}

/**
 * Deterministic id derived from `input` for callers that need a hash
 * without Outlook (test fixtures, manual inserts). Previously this
 * ignored `input` and returned `randomUUID()` per call, breaking any
 * caller that relied on the documented determinism for stable dedupe.
 */
export function pseudoId(input: string): string {
  const h = createHash("sha256").update(String(input)).digest("hex").slice(0, 32);
  return `lead_${h}`;
}
