"use client";

import * as React from "react";
import {
  Card,
  CardHeader,
  CardTitle,
  CardContent,
  Button,
  Textarea,
} from "@/components/ui/primitives";
import { Pill } from "@/components/ui/Pill";
import { fmtRelative } from "@/lib/utils";
import { useAbortablePoll } from "@/hooks/useAbortablePoll";
import type { LeadCategory } from "@/lib/leads/types";

const POLL_MS = 8000;

interface DraftEntry {
  id: string;
  fromName: string;
  fromEmail: string;
  subject: string;
  receivedAt: string;
  category: LeadCategory;
  rationale: string;
  draftReply: string;
  targetInbox: string;
  outlookDraftId: string | null;
  outlookDraftedAt: string | null;
  action: "pending" | "sending" | "sent" | "discarded";
}

interface SkippedEntry {
  id: string;
  fromEmail: string;
  subject: string;
  receivedAt: string;
  category: LeadCategory;
  rationale: string;
}

interface AccountStat {
  targetInbox: string;
  leadsInserted: number;
  draftsPushed: number;
  draftsQueued: number;
}

interface DraftsListResponse {
  ok: boolean;
  drafted: DraftEntry[];
  awaitingPush: DraftEntry[];
  skipped: SkippedEntry[];
  perAccount: AccountStat[];
  generatedAt: string;
}

const CATEGORY_VARIANT: Record<LeadCategory, "ok" | "info" | "warn" | "default"> = {
  investor: "ok",
  biotech: "ok",
  "yc-peer": "ok",
  "customer-reply": "ok",
  recruiter: "info",
  school: "info",
  "other-real": "info",
  newsletter: "default",
  system: "default",
  spam: "warn",
};

const CATEGORY_LABEL: Record<LeadCategory, string> = {
  investor: "Investor",
  biotech: "Biotech",
  "yc-peer": "YC peer",
  "customer-reply": "Customer reply",
  recruiter: "Recruiter",
  school: "School / Professor",
  "other-real": "Work-relevant",
  newsletter: "Newsletter",
  system: "System",
  spam: "Spam",
};

export function DraftsClient(): React.JSX.Element {
  const [data, setData] = React.useState<DraftsListResponse | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const [busy, setBusy] = React.useState(false);
  const [toast, setToast] = React.useState<string | null>(null);
  const toastTimer = React.useRef<ReturnType<typeof setTimeout> | null>(null);

  const showToast = React.useCallback((msg: string) => {
    if (toastTimer.current) clearTimeout(toastTimer.current);
    setToast(msg);
    toastTimer.current = setTimeout(() => {
      setToast(null);
      toastTimer.current = null;
    }, 3500);
  }, []);
  React.useEffect(() => {
    return () => {
      if (toastTimer.current) clearTimeout(toastTimer.current);
    };
  }, []);

  const { refresh } = useAbortablePoll<DraftsListResponse>({
    fetcher: async (signal) => {
      const res = await fetch("/api/email/drafts", { signal });
      if (!res.ok) throw new Error(`status ${res.status}`);
      return (await res.json()) as DraftsListResponse;
    },
    intervalMs: POLL_MS,
    deps: [],
    onSuccess: (d) => {
      setData(d);
      setError(null);
    },
    onError: (err) => setError(err.message),
  });

  async function runSweep() {
    setBusy(true);
    showToast("Running sweep…");
    try {
      const res = await fetch("/api/flows/email_lead_sweep", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      });
      const json = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        error?: string;
        steps?: Array<{ label: string; ok: boolean; detail?: string }>;
      };
      if (!res.ok) throw new Error(json.error ?? `status ${res.status}`);
      const pushStep = json.steps?.find((s) => s.label === "push drafts");
      const detail = pushStep?.detail ?? "sweep complete";
      showToast(`Sweep done — ${detail}`);
      void refresh();
    } catch (err) {
      showToast(`Sweep failed: ${(err as Error).message}`);
    } finally {
      setBusy(false);
    }
  }

  async function pushDrafts(targetInbox?: string) {
    setBusy(true);
    showToast(targetInbox ? `Pushing ${targetInbox}…` : "Pushing drafts…");
    try {
      const res = await fetch("/api/email/drafts", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ targetInbox, limit: 100 }),
      });
      const json = (await res.json().catch(() => ({}))) as {
        pushed?: number;
        failed?: number;
        skipped?: number;
        error?: string;
      };
      if (!res.ok) throw new Error(json.error ?? `status ${res.status}`);
      const skipped = json.skipped ? ` · ${json.skipped} skipped` : "";
      const failed = json.failed ? ` · ${json.failed} failed` : "";
      showToast(`${json.pushed ?? 0} saved to Outlook${skipped}${failed}`);
      void refresh();
    } catch (err) {
      showToast(`Push failed: ${(err as Error).message}`);
    } finally {
      setBusy(false);
    }
  }

  async function actLead(
    leadId: string,
    action: "send" | "discard" | "edit",
    draftOverride?: string,
  ): Promise<boolean> {
    try {
      const res = await fetch("/api/leads/act", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ leadId, action, draftOverride }),
      });
      if (!res.ok) {
        const err = (await res.json().catch(() => ({}))) as { error?: string };
        throw new Error(err.error ?? `status ${res.status}`);
      }
      showToast(
        action === "send"
          ? "Sent."
          : action === "edit"
            ? "Saved."
            : "Discarded.",
      );
      void refresh();
      return true;
    } catch (err) {
      showToast(
        `${action === "send" ? "Send" : action === "edit" ? "Save" : "Discard"} failed: ${
          (err as Error).message
        }`,
      );
      return false;
    }
  }

  const drafted = data?.drafted ?? [];
  const awaiting = data?.awaitingPush ?? [];
  const skipped = data?.skipped ?? [];
  const accounts = data?.perAccount ?? [];
  const totalDrafted = drafted.length;
  const totalAwaiting = awaiting.length;
  const lastSweepRel = fmtRelative(data?.generatedAt);

  return (
    <div className="min-h-screen bg-canvas">
      <div className="mx-auto max-w-5xl px-4 py-6 space-y-4">
        <header className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h1 className="font-mono text-2xl font-bold uppercase tracking-tight text-ink">
              Auto Drafts
            </h1>
            <p className="font-mono text-xs text-ink/70 mt-1">
              Watching {accounts.length} Outlook account
              {accounts.length === 1 ? "" : "s"} ·{" "}
              {totalDrafted} drafted · {totalAwaiting} queued · refreshed {lastSweepRel}
            </p>
          </div>
          <div className="flex gap-2">
            <Button onClick={runSweep} variant="primary" disabled={busy}>
              {busy ? "Running…" : "Run sweep ▶"}
            </Button>
            <Button
              onClick={() => void pushDrafts()}
              variant="default"
              disabled={busy || totalAwaiting === 0}
            >
              Push to Outlook
            </Button>
          </div>
        </header>

        {error && (
          <Card>
            <CardContent>
              <p className="font-mono text-xs text-err">
                Failed to load: {error}
              </p>
            </CardContent>
          </Card>
        )}

        <Card>
          <CardHeader>
            <CardTitle>Drafted in Outlook ({totalDrafted})</CardTitle>
          </CardHeader>
          <CardContent>
            {drafted.length === 0 && awaiting.length === 0 ? (
              <EmptyState />
            ) : drafted.length === 0 ? (
              <p className="font-mono text-xs text-ink/70">
                No drafts pushed yet. {totalAwaiting > 0
                  ? `${totalAwaiting} queued — they'll go to Outlook on the next sweep.`
                  : "Nothing important hit your inbox in the last sweep."}
              </p>
            ) : (
              <ul className="divide-y-2 divide-ink">
                {drafted.map((entry) => (
                  <DraftRow
                    key={entry.id}
                    entry={entry}
                    onDiscard={() => actLead(entry.id, "discard")}
                    onEdit={(draft) => actLead(entry.id, "edit", draft)}
                  />
                ))}
              </ul>
            )}
          </CardContent>
        </Card>

        {awaiting.length > 0 && (
          <Card>
            <CardHeader>
              <CardTitle>Queued for Outlook ({totalAwaiting})</CardTitle>
            </CardHeader>
            <CardContent>
              <ul className="divide-y-2 divide-ink">
                {awaiting.map((entry) => (
                  <DraftRow
                    key={entry.id}
                    entry={entry}
                    onDiscard={() => actLead(entry.id, "discard")}
                    onEdit={(draft) => actLead(entry.id, "edit", draft)}
                    queued
                  />
                ))}
              </ul>
            </CardContent>
          </Card>
        )}

        <Card>
          <CardHeader>
            <CardTitle>Per-account status</CardTitle>
          </CardHeader>
          <CardContent>
            {accounts.length === 0 ? (
              <p className="font-mono text-xs text-ink/70">
                No accounts seen yet — first sweep hasn't completed.
              </p>
            ) : (
              <ul className="space-y-2">
                {accounts.map((acct) => (
                  <li
                    key={acct.targetInbox || "default"}
                    className="flex items-center justify-between gap-3 font-mono text-xs"
                  >
                    <span className="flex items-center gap-2 truncate">
                      <span className="inline-block h-2 w-2 rounded-full bg-ok" />
                      <span className="font-bold text-ink truncate">
                        {acct.targetInbox || "(default account)"}
                      </span>
                    </span>
                    <span className="text-ink/70">
                      {acct.leadsInserted} captured · {acct.draftsPushed} drafted ·{" "}
                      {acct.draftsQueued} queued
                    </span>
                    <Button
                      size="sm"
                      variant="default"
                      disabled={busy || acct.draftsQueued === 0}
                      onClick={() => void pushDrafts(acct.targetInbox)}
                    >
                      Push
                    </Button>
                  </li>
                ))}
              </ul>
            )}
          </CardContent>
        </Card>

        {skipped.length > 0 && (
          <Card>
            <CardHeader>
              <CardTitle>Recently skipped (noise)</CardTitle>
            </CardHeader>
            <CardContent>
              <ul className="divide-y-2 divide-ink">
                {skipped.map((s) => (
                  <li key={s.id} className="py-2 font-mono text-xs">
                    <div className="flex items-start justify-between gap-3">
                      <div className="truncate">
                        <span className="font-bold text-ink truncate">
                          {s.fromEmail}
                        </span>
                        <span className="text-ink/60"> · {s.subject || "(no subject)"}</span>
                      </div>
                      <Pill variant="default">{CATEGORY_LABEL[s.category]}</Pill>
                    </div>
                    {s.rationale && (
                      <p className="text-ink/60 mt-1">{s.rationale}</p>
                    )}
                  </li>
                ))}
              </ul>
            </CardContent>
          </Card>
        )}
      </div>

      {toast && (
        <div className="fixed bottom-4 left-1/2 -translate-x-1/2 z-50">
          <Card>
            <CardContent>
              <p className="font-mono text-xs text-ink">{toast}</p>
            </CardContent>
          </Card>
        </div>
      )}
    </div>
  );
}

function DraftRow({
  entry,
  queued,
  onDiscard,
  onEdit,
}: {
  entry: DraftEntry;
  queued?: boolean;
  onDiscard: () => Promise<boolean>;
  onEdit: (draft: string) => Promise<boolean>;
}): React.JSX.Element {
  const variant = CATEGORY_VARIANT[entry.category];
  const label = CATEGORY_LABEL[entry.category];
  const [draftText, setDraftText] = React.useState(entry.draftReply);
  const [editing, setEditing] = React.useState(false);
  const [busyAction, setBusyAction] = React.useState<
    "save" | "discard" | null
  >(null);

  React.useEffect(() => {
    setDraftText(entry.draftReply);
    setEditing(false);
    setBusyAction(null);
  }, [entry.id, entry.draftReply]);

  const isBusy = busyAction !== null;
  const draftChanged = draftText !== entry.draftReply;
  const canSave = draftText.trim().length > 0 && !isBusy;

  async function runAction(
    action: "save" | "discard",
    handler: () => Promise<boolean>,
  ) {
    setBusyAction(action);
    const ok = await handler();
    if (ok && action === "save") setEditing(false);
    setBusyAction(null);
  }

  return (
    <li className="py-3 first:pt-0 last:pb-0">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="flex items-center gap-2 flex-wrap">
            <span className="font-mono text-sm font-bold text-ink truncate">
              {entry.fromName || entry.fromEmail}
            </span>
            <span className="font-mono text-xs text-ink/60 truncate">
              &lt;{entry.fromEmail}&gt;
            </span>
            <Pill variant={variant}>{label}</Pill>
            {queued && <Pill variant="warn">Queued</Pill>}
          </div>
          <p className="font-mono text-xs text-ink mt-1 truncate">
            Re: {entry.subject || "(no subject)"}
          </p>
          <p className="font-mono text-[11px] text-ink/60 mt-0.5">
            {entry.targetInbox || "default account"} ·{" "}
            {fmtRelative(entry.receivedAt)} · {entry.rationale || "no rationale"}
          </p>
        </div>
      </div>
      <div className="mt-2">
        <Textarea
          aria-label={`Draft reply for ${entry.fromName || entry.fromEmail}`}
          value={draftText}
          onChange={(event) => setDraftText(event.target.value)}
          readOnly={!editing}
          disabled={isBusy}
          className={
            "min-h-[120px] font-mono text-xs " +
            (!editing ? "bg-canvas/50 text-ink" : "bg-surface text-ink")
          }
        />
      </div>
      <div className="mt-2 flex flex-wrap items-center gap-2">
        {!queued && (
          <span className="font-mono text-[11px] text-ink/60 self-center">
            ✓ in Outlook Drafts ·{" "}
            {fmtRelative(entry.outlookDraftedAt)}
          </span>
        )}
        <span className="ml-auto" />
        {editing ? (
          <>
            <Button
              variant="default"
              size="sm"
              disabled={!canSave || !draftChanged}
              onClick={() => void runAction("save", () => onEdit(draftText))}
            >
              {busyAction === "save" ? "Saving…" : "Save"}
            </Button>
            <Button
              variant="ghost"
              size="sm"
              disabled={isBusy}
              onClick={() => {
                setDraftText(entry.draftReply);
                setEditing(false);
              }}
            >
              Cancel
            </Button>
          </>
        ) : (
          <Button
            variant="default"
            size="sm"
            disabled={isBusy}
            onClick={() => setEditing(true)}
          >
            Edit
          </Button>
        )}
        <Button
          variant="ghost"
          size="sm"
          disabled={isBusy}
          onClick={() => void runAction("discard", onDiscard)}
        >
          {busyAction === "discard" ? "Discarding…" : "Discard"}
        </Button>
      </div>
    </li>
  );
}

function EmptyState(): React.JSX.Element {
  return (
    <div className="py-8 text-center space-y-2">
      <p className="font-mono text-sm font-bold text-ink uppercase">
        No drafts yet
      </p>
      <p className="font-mono text-xs text-ink/70 max-w-md mx-auto">
        I'll watch your Outlook accounts and draft replies for important
        emails — replies to your outbound campaigns, professors / .edu
        senders, and anything work-relevant. Drafts go to Outlook's Drafts
        folder. They're never sent automatically.
      </p>
      <p className="font-mono text-[11px] text-ink/60">
        Hit "Run sweep ▶" above to scan now, or wait for the cron tick.
      </p>
    </div>
  );
}
