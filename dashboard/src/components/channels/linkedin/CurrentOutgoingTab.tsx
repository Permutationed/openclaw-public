"use client";
import * as React from "react";
import { InviteCard, type InviteTarget, type InviteStatus } from "./InviteCard";
import { AutoWithdrawDrawer } from "./AutoWithdrawDrawer";

type PerTargetEntry = {
  slug: string;
  name: string;
  profileUrl: string;
  lastStatus: InviteStatus;
  firstSeenPendingAt?: string;
  acceptedAt?: string;
  withdrawnAt?: string;
  lastSeenAt?: string;
};

interface AcceptanceResponse {
  counts?: { pending: number; accepted: number; withdrawn: number; unknown: number };
  perTarget?: Record<string, PerTargetEntry>;
}

const COLUMNS: { key: InviteStatus; title: string; emptyHint: string }[] = [
  { key: "pending", title: "Pending", emptyHint: "No pending invites." },
  { key: "accepted", title: "Accepted", emptyHint: "No accepted invites yet." },
  { key: "withdrawn", title: "Withdrawn", emptyHint: "No withdrawn invites." },
];

interface Props {
  /** Override the default fetch URL — primarily a test seam. */
  fetchUrl?: string;
  /** Hook for confirm-then-withdraw logic — defaults to direct fetch + confirm dialog. */
  onWithdraw?: (target: PerTargetEntry) => Promise<void> | void;
  /** Hook for the "DM" button — usually switches the parent tab to DMs. */
  onDM?: (profileUrl: string) => void;
}

const DEFAULT_URL = "/api/linkedin/acceptance?include=perTarget";

async function defaultWithdraw(target: PerTargetEntry): Promise<void> {
  // BUG-A-32 (low): refuse to issue a withdraw on a row that's no longer
  // pending — between render and click the sender may have flipped it to
  // accepted, in which case the withdraw API now returns 409 (BUG-A-20)
  // and the audit log gets a noisy entry. Pre-check in the UI surfaces
  // the precondition with a clear message instead of a backend rejection.
  if (target.lastStatus !== "pending") {
    if (typeof window !== "undefined") {
      window.alert(
        `Cannot withdraw — this row is now "${target.lastStatus}". Refresh to see the latest state.`,
      );
    }
    return;
  }
  const ok = typeof window !== "undefined"
    ? window.confirm(
        `Withdraw the invite to ${target.name}? This is irreversible — LinkedIn blocks resending for ~3 weeks.`,
      )
    : true;
  if (!ok) return;
  const r = await fetch("/api/linkedin/withdraw", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ slug: target.slug, profileUrl: target.profileUrl }),
  });
  if (!r.ok) {
    let bodyMsg = "";
    try {
      const j = (await r.json()) as { error?: string };
      if (typeof j.error === "string") bodyMsg = j.error;
    } catch {
      /* fall through to status code */
    }
    throw new Error(bodyMsg || `withdraw failed: ${r.status}`);
  }
}

export function CurrentOutgoingTab({
  fetchUrl = DEFAULT_URL,
  onWithdraw,
  onDM,
}: Props = {}) {
  const [data, setData] = React.useState<AcceptanceResponse | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const [loading, setLoading] = React.useState(true);
  const [withdrawingUrl, setWithdrawingUrl] = React.useState<string | null>(
    null,
  );
  const [drawerOpen, setDrawerOpen] = React.useState(false);

  // B#16: generation token + AbortController + alive flag. A repeated
  // click on Refresh while the previous request is still in flight could
  // commit the OLDER response on top of the newer one; reload after
  // unmount could setState on a dead component.
  const reqGenRef = React.useRef(0);
  const ctrlRef = React.useRef<AbortController | null>(null);
  const aliveRef = React.useRef(true);

  const reload = React.useCallback(async () => {
    ctrlRef.current?.abort();
    const ctrl = new AbortController();
    ctrlRef.current = ctrl;
    const myGen = ++reqGenRef.current;
    if (!aliveRef.current) return;
    try {
      setLoading(true);
      const r = await fetch(fetchUrl, { cache: "no-store", signal: ctrl.signal });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const j = (await r.json()) as AcceptanceResponse;
      if (!aliveRef.current || myGen !== reqGenRef.current) return;
      setData(j);
      setError(null);
    } catch (err) {
      if ((err as Error)?.name === "AbortError") return;
      if (!aliveRef.current || myGen !== reqGenRef.current) return;
      setError((err as Error).message);
    } finally {
      if (aliveRef.current && myGen === reqGenRef.current) setLoading(false);
    }
  }, [fetchUrl]);

  React.useEffect(() => {
    aliveRef.current = true;
    void reload();
    return () => {
      aliveRef.current = false;
      reqGenRef.current += 1;
      ctrlRef.current?.abort();
    };
  }, [reload]);

  const grouped = React.useMemo(() => {
    const out: Record<InviteStatus, PerTargetEntry[]> = {
      pending: [],
      accepted: [],
      withdrawn: [],
      unknown: [],
    };
    const map = data?.perTarget ?? {};
    for (const entry of Object.values(map)) {
      out[entry.lastStatus]?.push(entry);
    }
    out.pending.sort((a, b) =>
      String(a.firstSeenPendingAt ?? "").localeCompare(
        String(b.firstSeenPendingAt ?? ""),
      ),
    );
    out.accepted.sort((a, b) =>
      String(b.acceptedAt ?? "").localeCompare(String(a.acceptedAt ?? "")),
    );
    return out;
  }, [data]);

  const handleWithdraw = React.useCallback(
    async (target: PerTargetEntry) => {
      setWithdrawingUrl(target.profileUrl);
      try {
        if (onWithdraw) await onWithdraw(target);
        else await defaultWithdraw(target);
        await reload();
      } catch (err) {
        if (aliveRef.current) setError((err as Error).message);
      } finally {
        if (aliveRef.current) setWithdrawingUrl(null);
      }
    },
    [onWithdraw, reload],
  );

  return (
    <div className="bg-surface min-h-full p-6">
      <div className="flex items-center justify-between mb-4">
        <h2 className="font-mono text-sm font-bold uppercase tracking-wider text-ink">
          Current Outgoing
        </h2>
        <div className="flex items-center gap-2">
          <button
            type="button"
            data-action="open-rules"
            onClick={() => setDrawerOpen(true)}
            className="px-3 py-1 border-2 border-ink bg-surface text-ink font-mono text-xs font-bold uppercase tracking-wider hover:bg-accent hover:text-white"
          >
            Auto-withdraw rules
          </button>
          <button
            type="button"
            onClick={() => void reload()}
            className="px-3 py-1 border-2 border-ink bg-surface text-ink font-mono text-xs font-bold uppercase tracking-wider hover:bg-ink hover:text-white"
          >
            Refresh
          </button>
        </div>
      </div>
      <AutoWithdrawDrawer
        open={drawerOpen}
        onClose={() => setDrawerOpen(false)}
      />
      {error && (
        <div
          role="alert"
          className="mb-3 p-2 border-2 border-err bg-err text-white font-mono text-xs"
        >
          {error}
        </div>
      )}
      <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
        {COLUMNS.map((col) => {
          const items = grouped[col.key];
          return (
            <div
              key={col.key}
              data-column={col.key}
              className="border-2 border-ink bg-surface-2 flex flex-col min-h-[200px]"
            >
              <div className="px-3 py-2 border-b-2 border-ink flex items-center justify-between">
                <span className="font-mono text-xs font-bold uppercase tracking-wider text-ink">
                  {col.title}
                </span>
                <span className="font-mono text-xs text-ink-mute">
                  {items.length}
                </span>
              </div>
              <div className="p-2 flex flex-col gap-2">
                {loading && items.length === 0 ? (
                  <div className="font-mono text-xs text-ink-mute p-2">
                    Loading…
                  </div>
                ) : items.length === 0 ? (
                  <div className="font-mono text-xs text-ink-mute p-2">
                    {col.emptyHint}
                  </div>
                ) : (
                  items.map((t) => (
                    <InviteCard
                      key={`${col.key}-${t.profileUrl}`}
                      target={t as InviteTarget}
                      onWithdraw={
                        col.key === "pending" ? () => handleWithdraw(t) : undefined
                      }
                      onDM={
                        col.key === "accepted" && onDM
                          ? () => onDM(t.profileUrl)
                          : undefined
                      }
                      withdrawing={withdrawingUrl === t.profileUrl}
                    />
                  ))
                )}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
