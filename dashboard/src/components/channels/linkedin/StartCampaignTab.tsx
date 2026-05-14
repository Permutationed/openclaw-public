"use client";
import * as React from "react";
import { Pill } from "@/components/ui/Pill";
import {
  Button,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  Input,
  ScrollArea,
} from "@/components/ui/primitives";
import { fmtRelative } from "@/lib/utils";
import { useAbortablePoll } from "@/hooks/useAbortablePoll";

type TargetStatus =
  | "pending"
  | "dry-run"
  | "sent"
  | "error"
  | "blocked"
  | "attempted";

interface CampaignTargetView {
  name: string;
  profileUrl: string;
  email: string;
  status: TargetStatus;
  rawStatus: string;
  lastAttempt: string | null;
  queuedAt?: string | null;
  lastError: string;
}

interface CampaignView {
  slug: string;
  dir: string;
  createdAt: string | null;
  lastActivityAt: string | null;
  targetCount: number;
  counts: Record<TargetStatus, number>;
  rows: CampaignTargetView[];
  screenshotUrl: string | null;
}

interface CampaignsResponse {
  campaignsDir: string;
  campaigns: CampaignView[];
}

interface CampaignSenderStatus {
  slug: string;
  state: "idle" | "running" | "stopping";
  perDay: number;
  jitterMinutes: number;
  quietHoursLocal: string;
  dryRun: boolean;
  connectOnly: boolean;
  startedAt: string | null;
  lastTickAt: string | null;
  nextTickAt: string | null;
  sentInRun: number;
  errorsInRun: number;
  lastError: string | null;
  cooldownUntil: string | null;
  cooldownReason: string | null;
  paceMode: "drip" | "burst";
  burstTotal: number;
  burstWindowMinutes: number;
  pendingRows?: number;
}

function minInt(value: string, fallback: number, min: number): number {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.round(n));
}

function burstRateStorageKey(slug: string): string {
  return `openclaw:linkedin:${slug}:burst-rate`;
}

function readStoredBurstRate(
  slug: string,
): { total: string; windowMinutes: string } | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.localStorage.getItem(burstRateStorageKey(slug));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as {
      total?: unknown;
      windowMinutes?: unknown;
    };
    const total = String(parsed.total ?? "");
    const windowMinutes = String(parsed.windowMinutes ?? "");
    if (minInt(total, 0, 0) <= 0 || minInt(windowMinutes, 0, 0) <= 0) return null;
    return { total, windowMinutes };
  } catch {
    return null;
  }
}

function writeStoredBurstRate(
  slug: string,
  total: string,
  windowMinutes: string,
): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(
      burstRateStorageKey(slug),
      JSON.stringify({ total, windowMinutes }),
    );
  } catch {
    /* localStorage may be unavailable; the sender status still reflects active runs. */
  }
}

async function readJson<T>(response: Response, fallback: string): Promise<T> {
  const contentType = response.headers.get("content-type") ?? "";
  if (!contentType.toLowerCase().includes("application/json")) {
    const text = await response.text().catch(() => "");
    const htmlHint = /^\s*</.test(text)
      ? " (route returned HTML instead of JSON)"
      : "";
    throw new Error(
      `${fallback}: ${response.status} ${response.statusText}${htmlHint}`,
    );
  }

  const payload = (await response.json().catch(() => {
    throw new Error(`${fallback}: invalid JSON response`);
  })) as { error?: unknown };

  if (!response.ok) {
    throw new Error(
      typeof payload.error === "string"
        ? payload.error
        : `${fallback}: ${response.status} ${response.statusText}`,
    );
  }

  return payload as T;
}

function statusTone(
  status: TargetStatus,
): "ok" | "warn" | "err" | "accent" | "default" {
  if (status === "sent" || status === "attempted") return "ok";
  if (status === "blocked") return "warn";
  if (status === "error") return "err";
  if (status === "dry-run") return "accent";
  return "default";
}

export function StartCampaignTab() {
  const [data, setData] = React.useState<CampaignsResponse | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const [sender, setSender] = React.useState<CampaignSenderStatus | null>(null);
  const [senderError, setSenderError] = React.useState<string | null>(null);
  const [senderBusy, setSenderBusy] = React.useState(false);
  const [burstTotalInput, setBurstTotalInput] = React.useState("4");
  const [burstWindowInput, setBurstWindowInput] = React.useState("30");
  const [rateTouched, setRateTouched] = React.useState(false);

  // L4: synchronous mount guard so interval-driven loads that resolve
  // AFTER the tab unmounts don't call setState on a dead component. The
  // AbortControllers below cancel the network read but a response that's
  // already in flight (and gets parsed before the abort propagates) can
  // still hit the catch path.
  const aliveRef = React.useRef(true);
  React.useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
    };
  }, []);

  // BUG_AUDIT #016 — use useAbortablePoll so the previous in-flight cycle is
  // aborted before the next one starts AND a stale resolution that races
  // past the abort is dropped via the seq guard. Without this, an older
  // load() could finish AFTER a newer one and clobber state.
  //
  // BUG_AUDIT #014 — the manual Refresh button and the post-auto-send
  // reload now route through the same hook-managed refresh() so they
  // inherit the seq/abort guard. A slow manual refresh used to be able to
  // resolve AFTER a fresher poll and clobber state.
  const fetchCampaigns = React.useCallback(
    async (signal: AbortSignal): Promise<CampaignsResponse> => {
      const r = await fetch("/api/linkedin/campaigns", {
        cache: "no-store",
        signal,
      });
      return await readJson<CampaignsResponse>(r, "campaign readback failed");
    },
    [],
  );

  const { refresh: refreshCampaigns } = useAbortablePoll<CampaignsResponse>({
    fetcher: fetchCampaigns,
    intervalMs: 8000,
    pauseWhenHidden: true,
    onSuccess: (j) => {
      setData(j);
      setError(null);
    },
    onError: (err) => setError(err.message),
  });

  const campaigns = data?.campaigns ?? [];
  const totals = campaigns.reduce(
    (acc, campaign) => {
      acc.pending += campaign.counts.pending;
      acc.sent += campaign.counts.sent + campaign.counts.attempted;
      acc.blocked += campaign.counts.blocked;
      acc.error += campaign.counts.error;
      return acc;
    },
    { pending: 0, sent: 0, blocked: 0, error: 0 },
  );
  const latest = campaigns[0] ?? null;
  const latestSlug = latest?.slug ?? null;
  const finalCount = latest
    ? latest.counts.sent +
      latest.counts.attempted +
      latest.counts.error +
      latest.counts.blocked
    : 0;
  const recentSent = campaigns
    .flatMap((campaign) =>
      campaign.rows
        .filter((row) => row.status === "sent" || row.status === "attempted")
        .map((row) => ({ campaign: campaign.slug, row })),
    )
    .sort((a, b) =>
      (b.row.lastAttempt ?? "").localeCompare(a.row.lastAttempt ?? ""),
    )
    .slice(0, 6);

  // BUG_AUDIT #016 — sender poller migrated onto useAbortablePoll for the
  // same stale-response protection as the campaigns poller above.
  const latestSlug2 = latest?.slug ?? "";
  const fetchSender = React.useCallback(
    async (signal: AbortSignal): Promise<CampaignSenderStatus | null> => {
      if (!latestSlug2) return null;
      const r = await fetch(
        `/api/linkedin/campaigns/${encodeURIComponent(latestSlug2)}/sender`,
        {
          cache: "no-store",
          signal,
        },
      );
      const j = await readJson<{ sender: CampaignSenderStatus }>(
        r,
        "sender status failed",
      );
      return j.sender;
    },
    [latestSlug2],
  );

  useAbortablePoll<CampaignSenderStatus | null>({
    fetcher: fetchSender,
    intervalMs: latestSlug2 ? 8000 : 0,
    deps: [latestSlug2],
    pauseWhenHidden: true,
    onSuccess: (s) => {
      if (!s) return;
      setSender(s);
      setSenderError(null);
    },
    onError: (err) => setSenderError(err.message),
  });

  React.useEffect(() => {
    if (!latestSlug) return;
    const stored = readStoredBurstRate(latestSlug);
    setRateTouched(Boolean(stored));
    if (!stored) return;
    setBurstTotalInput(stored.total);
    setBurstWindowInput(stored.windowMinutes);
  }, [latestSlug]);

  React.useEffect(() => {
    if (!latestSlug || sender?.slug !== latestSlug) return;
    if (
      sender.paceMode !== "burst" ||
      sender.burstTotal <= 0 ||
      sender.burstWindowMinutes <= 0
    )
      return;
    if (sender.state !== "running" && rateTouched) return;

    const total = String(sender.burstTotal);
    const windowMinutes = String(sender.burstWindowMinutes);
    setBurstTotalInput(total);
    setBurstWindowInput(windowMinutes);
    writeStoredBurstRate(latestSlug, total, windowMinutes);
  }, [
    latestSlug,
    rateTouched,
    sender?.slug,
    sender?.state,
    sender?.paceMode,
    sender?.burstTotal,
    sender?.burstWindowMinutes,
  ]);

  function updateBurstTotal(value: string) {
    setRateTouched(true);
    setBurstTotalInput(value);
    if (latestSlug) writeStoredBurstRate(latestSlug, value, burstWindowInput);
  }

  function updateBurstWindow(value: string) {
    setRateTouched(true);
    setBurstWindowInput(value);
    if (latestSlug) writeStoredBurstRate(latestSlug, burstTotalInput, value);
  }

  async function postSender(action: "resume" | "pause") {
    if (!latest) return;
    const burstTotal = minInt(burstTotalInput, 4, 1);
    const burstWindowMinutes = minInt(burstWindowInput, 30, 1);
    const equivalentPerDay = Math.ceil(
      (burstTotal * 24 * 60) / burstWindowMinutes,
    );
    if (action === "resume") {
      const ok = window.confirm(
        [
          `Continue LinkedIn auto-send for ${latest.slug}?`,
          "",
          `This will send real connect-only LinkedIn requests from ${latest.counts.pending} pending rows using your signed-in account.`,
          `Rate: ${burstTotal} per ${burstWindowMinutes} minutes, randomized throughout each window.`,
          `Equivalent pace: about ${equivalentPerDay}/day. Quiet hours: 22-7 local.`,
        ].join("\n"),
      );
      if (!ok) return;
      setBurstTotalInput(String(burstTotal));
      setBurstWindowInput(String(burstWindowMinutes));
      writeStoredBurstRate(
        latest.slug,
        String(burstTotal),
        String(burstWindowMinutes),
      );
    }
    setSenderBusy(true);
    try {
      const r = await fetch(
        `/api/linkedin/campaigns/${encodeURIComponent(latest.slug)}/sender`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action,
            confirmed: action === "resume",
            burstTotal,
            burstWindowMinutes,
            jitterMinutes: 20,
            quietHoursLocal: "22-7",
          }),
        },
      );
      const j = await readJson<{ sender: CampaignSenderStatus }>(
        r,
        `auto-send ${action} failed`,
      );
      if (!aliveRef.current) return;
      setSender(j.sender);
      setSenderError(null);
      await refreshCampaigns();
    } catch (err) {
      if (aliveRef.current) setSenderError((err as Error).message);
    } finally {
      if (aliveRef.current) setSenderBusy(false);
    }
  }

  return (
    <div className="bg-surface min-h-full p-6">
      <Card>
        <CardHeader>
          <CardTitle>Campaign runs</CardTitle>
          <div className="flex items-center gap-2">
            {data && <Pill variant="ok">{totals.sent} total sent</Pill>}
            {data && <Pill variant="default">{totals.pending} pending</Pill>}
            {data && totals.blocked > 0 && (
              <Pill variant="warn">{totals.blocked} blocked</Pill>
            )}
            <Button
              variant="ghost"
              size="sm"
              onClick={() => void refreshCampaigns()}
            >
              Refresh
            </Button>
          </div>
        </CardHeader>
        <CardContent className="space-y-3">
          {error && (
            <div className="text-xs font-mono text-red-700">{error}</div>
          )}
          {!latest && !error && (
            <div className="text-xs font-mono text-ink-mute">
              loading campaign state...
            </div>
          )}
          {latest && (
            <>
              <div className="flex flex-wrap items-center gap-2 text-xs font-mono text-ink-mute">
                <span className="font-bold text-ink">{latest.slug}</span>
                <span>
                  {finalCount}/{latest.targetCount} final
                </span>
                <span>{latest.counts.pending} pending</span>
                <span>
                  {latest.counts.sent + latest.counts.attempted} sent
                </span>
                {latest.lastActivityAt && (
                  <span>updated {fmtRelative(latest.lastActivityAt)}</span>
                )}
                {latest.screenshotUrl && (
                  <a
                    className="underline text-ink"
                    href={latest.screenshotUrl}
                    target="_blank"
                    rel="noreferrer"
                  >
                    evidence
                  </a>
                )}
              </div>
              <div className="flex flex-wrap items-center justify-between gap-3 border-2 border-ink bg-surface-2 px-3 py-2 text-xs font-mono">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-bold text-ink">Campaign sender</span>
                  <Pill variant={sender?.state === "running" ? "ok" : "default"}>
                    {sender?.state ?? "loading"}
                  </Pill>
                  {sender?.state === "running" && sender.nextTickAt && (
                    <span>next {fmtRelative(sender.nextTickAt)}</span>
                  )}
                  {sender?.state === "running" && (
                    <span>
                      {sender.paceMode === "burst" && sender.burstTotal > 0
                        ? `${sender.burstTotal}/${sender.burstWindowMinutes}min`
                        : `${sender.perDay}/day`}
                    </span>
                  )}
                  {sender?.state !== "running" &&
                    sender?.paceMode === "burst" &&
                    sender.burstTotal > 0 && (
                      <span>
                        {sender.burstTotal}/{sender.burstWindowMinutes}min last run
                      </span>
                    )}
                  {sender?.cooldownUntil && (
                    <Pill variant="warn">
                      cooldown {sender.cooldownReason ?? ""} until{" "}
                      {fmtRelative(sender.cooldownUntil)}
                    </Pill>
                  )}
                  {sender?.state === "running" && (
                    <span>
                      {sender.sentInRun} sent · {sender.errorsInRun} errors this
                      run
                    </span>
                  )}
                </div>
                <div className="flex items-end gap-2">
                  <label className="grid gap-1 text-[10px] uppercase tracking-wide text-ink-mute">
                    Outbound
                    <Input
                      type="number"
                      min={1}
                      value={burstTotalInput}
                      disabled={sender?.state === "running" || senderBusy}
                      onChange={(event) => updateBurstTotal(event.target.value)}
                      className="h-8 w-20 px-2 py-1 text-xs font-mono"
                    />
                  </label>
                  <label className="grid gap-1 text-[10px] uppercase tracking-wide text-ink-mute">
                    Minutes
                    <Input
                      type="number"
                      min={1}
                      value={burstWindowInput}
                      disabled={sender?.state === "running" || senderBusy}
                      onChange={(event) => updateBurstWindow(event.target.value)}
                      className="h-8 w-20 px-2 py-1 text-xs font-mono"
                    />
                  </label>
                  {sender?.state === "running" ? (
                    <Button
                      variant="danger"
                      size="sm"
                      disabled={senderBusy}
                      onClick={() => void postSender("pause")}
                    >
                      Pause auto-send
                    </Button>
                  ) : (
                    <Button
                      variant="primary"
                      size="sm"
                      disabled={senderBusy || latest.counts.pending === 0}
                      onClick={() => void postSender("resume")}
                    >
                      {latest.counts.sent + latest.counts.attempted > 0
                        ? "Continue auto-send"
                        : "Start auto-send"}
                    </Button>
                  )}
                </div>
              </div>
              {senderError && (
                <div className="text-xs font-mono text-red-700">
                  {senderError}
                </div>
              )}
              <ScrollArea className="max-h-[190px] border-2 border-ink bg-surface">
                <div className="divide-y divide-border-soft">
                  {latest.rows.map((row) => (
                    <div
                      key={row.profileUrl}
                      className="grid grid-cols-[1fr_auto] gap-3 px-3 py-2 text-xs"
                    >
                      <div className="min-w-0">
                        <div className="font-bold text-ink truncate">
                          {row.name || row.profileUrl}
                        </div>
                        <div className="font-mono text-[11px] text-ink-mute truncate">
                          {row.profileUrl}
                        </div>
                        {row.lastError && (
                          <div className="text-[11px] text-ink-soft truncate">
                            {row.lastError}
                          </div>
                        )}
                      </div>
                      <div className="text-right space-y-1">
                        <Pill variant={statusTone(row.status)}>{row.status}</Pill>
                        {row.lastAttempt && (
                          <div className="font-mono text-[10px] text-ink-mute">
                            {fmtRelative(row.lastAttempt)}
                          </div>
                        )}
                      </div>
                    </div>
                  ))}
                </div>
              </ScrollArea>
              {recentSent.length > 0 && (
                <div className="space-y-2">
                  <div className="text-[11px] uppercase tracking-wide text-ink-mute">
                    Sent invites
                  </div>
                  <div className="grid gap-1">
                    {recentSent.map(({ campaign, row }) => (
                      <div
                        key={`${campaign}-${row.profileUrl}`}
                        className="grid grid-cols-[1fr_auto] gap-3 border border-border-soft bg-surface px-2 py-1 text-[11px]"
                      >
                        <div className="min-w-0">
                          <span className="font-bold text-ink">
                            {row.name || row.profileUrl}
                          </span>
                          <span className="font-mono text-ink-mute">
                            {" "}· {campaign}
                          </span>
                        </div>
                        <div className="font-mono text-ink-mute">
                          {row.lastAttempt
                            ? fmtRelative(row.lastAttempt)
                            : "sent"}
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
