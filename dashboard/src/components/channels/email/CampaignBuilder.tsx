"use client";
import * as React from "react";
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
import type { NewCampaignInput, SendMode } from "@/lib/email/campaigns";

export interface CampaignBuilderProps {
  /** Defaults to ["owner@astraea.example", "owner@astraea.example"]. */
  accounts?: string[];
  onBack: () => void;
  onSubmit: (input: NewCampaignInput) => Promise<{ slug: string }>;
}

const DEFAULT_ACCOUNTS = [
  "owner@astraea.example",
  "owner@astraea.example",
];

/**
 * Best-effort CSV row count for the live save-draft button label.
 * Skips a leading header row if it looks like one (contains "name" or "email"
 * column header). We deliberately keep this loose — the server-side
 * `parseRosterCsv` is the source of truth for the real roster shape.
 */
export function countCsvRows(csvText: string): number {
  const text = csvText.replace(/^﻿/, "");
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
  if (lines.length === 0) return 0;
  const first = lines[0].toLowerCase();
  // Header heuristic: if the first line contains an "email" header field.
  const looksLikeHeader =
    /(^|,)\s*email\s*(,|$)/.test(first) ||
    /(^|,)\s*name\s*(,|$)/.test(first);
  return looksLikeHeader ? Math.max(0, lines.length - 1) : lines.length;
}

export function CampaignBuilder({
  accounts,
  onBack,
  onSubmit,
}: CampaignBuilderProps) {
  const accountOptions = accounts && accounts.length ? accounts : DEFAULT_ACCOUNTS;

  const [name, setName] = React.useState("");
  const [subject, setSubject] = React.useState("");
  const [body, setBody] = React.useState("");
  const [csvText, setCsvText] = React.useState("");
  const [fromAccount, setFromAccount] = React.useState(accountOptions[0] ?? "");
  const [mode, setMode] = React.useState<"now" | "scheduled">("now");
  const [scheduledAt, setScheduledAt] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);

  const csvRowCount = React.useMemo(() => countCsvRows(csvText), [csvText]);

  const trimmedName = name.trim();
  const trimmedSubject = subject.trim();
  const trimmedBody = body.trim();
  // BUG_AUDIT #018 — reject scheduled times in the past. `Date.parse` only
  // verifies the string is parseable; it accepts past timestamps. Require
  // the parsed instant to be strictly after `now` so a Saturday's scheduled
  // campaign can't be silently kicked off the moment it's submitted.
  const scheduleValid =
    mode === "now" ||
    (scheduledAt.length > 0 &&
      Number.isFinite(Date.parse(scheduledAt)) &&
      Date.parse(scheduledAt) > Date.now());
  const valid =
    trimmedName.length > 0 &&
    trimmedSubject.length > 0 &&
    trimmedBody.length > 0 &&
    csvRowCount > 0 &&
    fromAccount.length > 0 &&
    scheduleValid;

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!valid || busy) return;
    setBusy(true);
    setError(null);
    const sendMode: SendMode =
      mode === "now"
        ? { kind: "now" }
        : { kind: "scheduled", at: new Date(scheduledAt).toISOString() };
    const input: NewCampaignInput = {
      name: trimmedName,
      fromAccount,
      template: { subject: trimmedSubject, body: trimmedBody },
      audience: { kind: "csv", csvText },
      sendMode,
    };
    try {
      await onSubmit(input);
      onBack();
    } catch (err) {
      setError((err as Error).message || "Failed to create campaign");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex flex-col gap-4">
      <div className="flex items-center justify-between">
        <Button
          type="button"
          variant="ghost"
          size="sm"
          onClick={onBack}
          aria-label="Back to campaigns"
        >
          ← Back to campaigns
        </Button>
      </div>

      <form
        aria-label="Campaign builder"
        onSubmit={handleSubmit}
        className="grid grid-cols-1 gap-4 lg:grid-cols-[2fr_1fr]"
      >
        {/* Left column */}
        <div className="flex flex-col gap-4">
          <Card>
            <CardHeader>
              <CardTitle>CAMPAIGN NAME</CardTitle>
            </CardHeader>
            <CardContent>
              <Input
                name="campaignName"
                aria-label="Campaign name"
                placeholder="YC W26 investors"
                value={name}
                onChange={(e) => setName(e.target.value)}
                required
              />
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle>TEMPLATE</CardTitle>
            </CardHeader>
            <CardContent>
              <div className="flex flex-col gap-3">
                <FieldRow label="Subject">
                  <Input
                    name="templateSubject"
                    aria-label="Template subject"
                    placeholder="Hi {{name}} — quick intro"
                    value={subject}
                    onChange={(e) => setSubject(e.target.value)}
                    required
                  />
                </FieldRow>
                <Textarea
                  name="templateBody"
                  aria-label="Template body"
                  placeholder={
                    "Hi {{name}},\n\nNoticed {{company}} is doing X — wanted to reach out about ..."
                  }
                  value={body}
                  onChange={(e) => setBody(e.target.value)}
                  className="min-h-[180px]"
                  required
                />
                <p className="font-mono text-[11px] uppercase tracking-wider text-ink-mute">
                  Use{" "}
                  <code className="font-bold">{"{{name}}"}</code>,{" "}
                  <code className="font-bold">{"{{company}}"}</code>, or any
                  CSV column as a placeholder.
                </p>
              </div>
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle>AUDIENCE</CardTitle>
            </CardHeader>
            <CardContent>
              <div className="flex flex-col gap-2">
                <p className="font-mono text-[11px] uppercase tracking-wider text-ink-mute">
                  Paste CSV — first row should be headers (
                  <code className="font-bold">name,email,company</code>
                  ).
                </p>
                <Textarea
                  name="audienceCsv"
                  aria-label="Audience CSV"
                  placeholder={
                    "name,email,company\nSarah Lee,sarah@acme.vc,Acme Ventures"
                  }
                  value={csvText}
                  onChange={(e) => setCsvText(e.target.value)}
                  className="min-h-[200px] font-mono text-xs"
                  required
                />
                <p
                  data-csv-row-count
                  className="font-mono text-[11px] uppercase tracking-wider text-ink-mute"
                >
                  {csvRowCount} email{csvRowCount === 1 ? "" : "s"} parsed
                </p>
              </div>
            </CardContent>
          </Card>
        </div>

        {/* Right column */}
        <div className="flex flex-col gap-4">
          <Card>
            <CardHeader>
              <CardTitle>SEND</CardTitle>
            </CardHeader>
            <CardContent>
              <div className="flex flex-col gap-4">
                <FieldRow label="Send from">
                  <select
                    name="fromAccount"
                    aria-label="Send from account"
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

                <fieldset className="flex flex-col gap-2">
                  <legend className="font-mono text-[11px] font-bold uppercase tracking-wider text-ink-mute mb-1">
                    When to send
                  </legend>
                  <label className="flex items-center gap-2 font-mono text-xs uppercase tracking-wider">
                    <input
                      type="radio"
                      name="sendMode"
                      value="now"
                      checked={mode === "now"}
                      onChange={() => setMode("now")}
                    />
                    Send all now
                  </label>
                  <label className="flex flex-col gap-2 font-mono text-xs uppercase tracking-wider">
                    <span className="flex items-center gap-2">
                      <input
                        type="radio"
                        name="sendMode"
                        value="scheduled"
                        checked={mode === "scheduled"}
                        onChange={() => setMode("scheduled")}
                      />
                      Schedule all for…
                    </span>
                    {mode === "scheduled" ? (
                      <input
                        type="datetime-local"
                        name="scheduledAt"
                        aria-label="Scheduled send time"
                        value={scheduledAt}
                        onChange={(e) => setScheduledAt(e.target.value)}
                        className="border-2 border-ink bg-surface px-2 py-1 font-mono text-xs"
                      />
                    ) : null}
                  </label>
                </fieldset>
              </div>
            </CardContent>
          </Card>

          <Button
            type="submit"
            variant="primary"
            size="lg"
            disabled={!valid || busy}
            aria-busy={busy}
            className={cn("w-full")}
          >
            {busy
              ? "Saving draft…"
              : `Save campaign draft · ${csvRowCount} email${csvRowCount === 1 ? "" : "s"}`}
          </Button>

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
    </div>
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
    <label className="flex flex-col gap-1.5">
      <span className="font-mono text-[11px] font-bold uppercase tracking-wider text-ink-mute">
        {label}
      </span>
      {children}
    </label>
  );
}
