"use client";
import * as React from "react";
import { Pill } from "@/components/ui/Pill";
import {
  Card,
  CardHeader,
  CardTitle,
  CardContent,
  Button,
  Input,
  Textarea,
} from "@/components/ui/primitives";
import { cn } from "@/lib/utils";
import type {
  DraftResponse,
  DraftCitation,
} from "@/lib/email/draft-maker";

export type SendMode =
  | { kind: "now" }
  | { kind: "scheduled"; at: string };

export interface SendPayload {
  to: string;
  subject: string;
  body: string;
  fromAccount: string;
  sendMode: SendMode;
}

export interface ActiveDraftCardProps {
  draft: DraftResponse;
  /** Configurable list of accounts. Defaults to the local pair. */
  accounts?: string[];
  onClear: () => void;
  onRegenerate: () => Promise<void>;
  onSend: (filled: SendPayload) => Promise<{ ok: boolean; error?: string }>;
  onSaveDraft: (
    filled: SendPayload,
  ) => Promise<{ ok: boolean; error?: string }>;
}

const DEFAULT_ACCOUNTS = [
  "owner@astraea.example",
  "owner@astraea.example",
];

function citationLabel(c: DraftCitation): string {
  const src = c.source === "hyper" ? "HYPER" : "CALENDAR";
  return `${src} · ${c.refKey}`;
}

export function ActiveDraftCard({
  draft,
  accounts,
  onClear,
  onRegenerate,
  onSend,
  onSaveDraft,
}: ActiveDraftCardProps) {
  const accountOptions = React.useMemo(() => {
    const base = accounts && accounts.length ? accounts : DEFAULT_ACCOUNTS;
    // Ensure draft.fromAccount is in the list so it remains selectable.
    if (draft.fromAccount && !base.includes(draft.fromAccount)) {
      return [draft.fromAccount, ...base];
    }
    return base;
  }, [accounts, draft.fromAccount]);

  // Local editable state, seeded from draft.
  const [to, setTo] = React.useState(draft.to);
  const [subject, setSubject] = React.useState(draft.subject);
  const [body, setBody] = React.useState(draft.body);
  const [fromAccount, setFromAccount] = React.useState(
    draft.fromAccount || accountOptions[0] || "",
  );
  const [mode, setMode] = React.useState<"now" | "scheduled">("now");
  const [scheduledAt, setScheduledAt] = React.useState("");
  const [error, setError] = React.useState<string | null>(null);
  const [busy, setBusy] = React.useState<
    "send" | "save" | "regen" | null
  >(null);

  // If the parent swaps in a new draft (e.g. after Regenerate), reset fields.
  const draftSig = `${draft.to}|${draft.subject}|${draft.body}|${draft.fromAccount}`;
  const lastSig = React.useRef<string>(draftSig);
  React.useEffect(() => {
    if (draftSig !== lastSig.current) {
      lastSig.current = draftSig;
      setTo(draft.to);
      setSubject(draft.subject);
      setBody(draft.body);
      setFromAccount(
        draft.fromAccount || accountOptions[0] || "",
      );
      // BUG_AUDIT #019 — reset send mode + schedule when the draft changes
      // so a previous draft's "Schedule for Tue 2pm" doesn't carry over to
      // a freshly regenerated reply for a different recipient.
      setMode("now");
      setScheduledAt("");
      setError(null);
    }
  }, [draftSig, draft, accountOptions]);

  const trimmedTo = to.trim();
  const trimmedSubject = subject.trim();
  // BUG_AUDIT #020 — body must not be empty (recipient + subject alone
  // weren't enough; the form previously sent blank bodies).
  const trimmedBody = body.trim();
  const scheduleValid =
    mode === "now" ||
    (scheduledAt.length > 0 &&
      Number.isFinite(Date.parse(scheduledAt)) &&
      Date.parse(scheduledAt) > Date.now());
  const fieldsValid =
    trimmedTo.length > 0 &&
    trimmedSubject.length > 0 &&
    trimmedBody.length > 0;
  const sendDisabled = !fieldsValid || !scheduleValid || busy !== null;

  function buildPayload(): SendPayload {
    const sendMode: SendMode =
      mode === "now"
        ? { kind: "now" }
        : {
            kind: "scheduled",
            at: new Date(scheduledAt).toISOString(),
          };
    return {
      to: trimmedTo,
      subject: trimmedSubject,
      body,
      fromAccount,
      sendMode,
    };
  }

  async function runHandler(
    name: "send" | "save",
    handler: (p: SendPayload) => Promise<{ ok: boolean; error?: string }>,
  ) {
    setBusy(name);
    setError(null);
    try {
      const r = await handler(buildPayload());
      if (!r.ok) setError(r.error ?? `${name} failed`);
    } catch (err) {
      setError((err as Error).message || `${name} failed`);
    } finally {
      setBusy(null);
    }
  }

  async function handleRegen() {
    setBusy("regen");
    setError(null);
    try {
      await onRegenerate();
    } catch (err) {
      setError((err as Error).message || "regenerate failed");
    } finally {
      setBusy(null);
    }
  }

  return (
    <Card>
      <CardHeader>
        <div className="flex items-center gap-3">
          <CardTitle>DRAFT READY</CardTitle>
          <Pill variant="accent">Editable</Pill>
        </div>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          onClick={onClear}
          aria-label="New draft"
        >
          ← New draft
        </Button>
      </CardHeader>
      <CardContent>
        <form
          aria-label="Active draft"
          role="form"
          onSubmit={(e) => {
            e.preventDefault();
            if (!sendDisabled) void runHandler("send", onSend);
          }}
          className="flex flex-col gap-3"
        >
          <FieldRow label="From">
            <select
              name="fromAccount"
              aria-label="From account"
              value={fromAccount}
              onChange={(e) => setFromAccount(e.target.value)}
              className="w-full bg-surface border-2 border-ink px-3 py-2 text-sm text-ink font-mono"
            >
              {accountOptions.map((acct) => (
                <option key={acct} value={acct}>
                  {acct}
                </option>
              ))}
            </select>
          </FieldRow>
          <FieldRow label="To">
            <Input
              name="to"
              aria-label="Recipient"
              value={to}
              onChange={(e) => setTo(e.target.value)}
              placeholder="recipient@example.com"
            />
          </FieldRow>
          <FieldRow label="Subject">
            <Input
              name="subject"
              aria-label="Subject"
              value={subject}
              onChange={(e) => setSubject(e.target.value)}
            />
          </FieldRow>
          <Textarea
            name="body"
            aria-label="Body"
            value={body}
            onChange={(e) => setBody(e.target.value)}
            className="min-h-[220px]"
          />
          {draft.citations.length > 0 ? (
            <div
              className="flex flex-wrap gap-2"
              aria-label="Citations used in this draft"
            >
              {draft.citations.map((c, i) => (
                <span
                  key={`${c.source}-${c.refKey}-${i}`}
                  data-citation-pill="true"
                  title={c.snippet}
                  className={cn(
                    "border-2 border-ink px-2 py-0.5 font-mono text-[10px] font-bold uppercase tracking-wider",
                    c.source === "hyper"
                      ? "bg-info text-white"
                      : "bg-warn text-ink",
                  )}
                >
                  {citationLabel(c)}
                </span>
              ))}
            </div>
          ) : null}

          <div className="border-t-2 border-ink pt-3 flex flex-col gap-3">
            <fieldset className="flex items-center gap-4">
              <legend className="sr-only">Send mode</legend>
              <label className="flex items-center gap-2 font-mono text-xs uppercase tracking-wider">
                <input
                  type="radio"
                  name="sendMode"
                  value="now"
                  checked={mode === "now"}
                  onChange={() => setMode("now")}
                />
                Send now
              </label>
              <label className="flex items-center gap-2 font-mono text-xs uppercase tracking-wider">
                <input
                  type="radio"
                  name="sendMode"
                  value="scheduled"
                  checked={mode === "scheduled"}
                  onChange={() => setMode("scheduled")}
                />
                Schedule
              </label>
              {mode === "scheduled" ? (
                <input
                  type="datetime-local"
                  aria-label="Scheduled send time"
                  value={scheduledAt}
                  onChange={(e) => setScheduledAt(e.target.value)}
                  className="border-2 border-ink bg-surface px-2 py-1 font-mono text-xs"
                />
              ) : null}
            </fieldset>

            <div className="flex flex-wrap items-center justify-end gap-2">
              <Button
                type="button"
                variant="default"
                size="sm"
                onClick={() => void handleRegen()}
                disabled={busy !== null}
              >
                Regenerate
              </Button>
              <Button
                type="button"
                variant="default"
                size="sm"
                onClick={() => void runHandler("save", onSaveDraft)}
                disabled={!fieldsValid || busy !== null}
              >
                Save as Outlook draft
              </Button>
              <Button
                type="submit"
                variant="primary"
                size="sm"
                disabled={sendDisabled}
                aria-label="Send"
              >
                {busy === "send" ? "Sending…" : "Send"}
              </Button>
            </div>
            {error ? (
              <div
                role="alert"
                className="border-2 border-err bg-err/10 px-3 py-2 font-mono text-xs text-err"
              >
                {error}
              </div>
            ) : null}
          </div>
        </form>
      </CardContent>
    </Card>
  );
}

function FieldRow({
  label,
  children,
}: {
  label: string;
  children: React.ReactNode;
}) {
  return (
    <label className="grid grid-cols-[80px_1fr] items-center gap-3">
      <span className="font-mono text-[11px] font-bold uppercase tracking-wider text-ink-mute">
        {label}
      </span>
      {children}
    </label>
  );
}
