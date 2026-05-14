"use client";

import * as React from "react";
import { Card, CardContent, CardHeader, CardTitle, Button } from "@/components/ui/primitives";
import { Pill } from "@/components/ui/Pill";
import { fmtRelative } from "@/lib/utils";

interface LoginInfo {
  state: "idle" | "awaiting" | "logged_in" | "failed";
  startedAt: string | null;
  finishedAt: string | null;
  message: string | null;
  loggedIn: boolean;
  lastCheckAt: string | null;
}

interface LinkedInSessionPanelProps {
  profileConfigured: boolean;
  profileMtimeIso: string | null;
}

export function LinkedInSessionPanel({
  profileConfigured,
  profileMtimeIso,
}: LinkedInSessionPanelProps) {
  const [info, setInfo] = React.useState<LoginInfo | null>(null);
  const [busy, setBusy] = React.useState<"start" | "check" | null>(null);
  const [note, setNote] = React.useState("");

  // previously fired refresh(false) and refresh(true) in
  // parallel on mount; whichever response landed last won, so a stale
  // non-forced check could overwrite the forced live check. Track a
  // monotonic sequence and discard stale responses.
  const refreshSeqRef = React.useRef(0);
  const refresh = React.useCallback(async (forceCheck = false) => {
    const mySeq = ++refreshSeqRef.current;
    try {
      const res = await fetch(`/api/linkedin/login${forceCheck ? "?refresh=1" : ""}`, {
        cache: "no-store",
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const j = (await res.json()) as LoginInfo;
      if (mySeq !== refreshSeqRef.current) return;
      setInfo(j);
    } catch (err) {
      if (mySeq !== refreshSeqRef.current) return;
      setNote(`session check failed: ${(err as Error).message}`);
    }
  }, []);

  // Initial mount: single force-refresh (avoids the race where two
  // parallel refresh(false) + refresh(true) calls landed in non-deterministic
  // order and stale data could overwrite fresh data).
  React.useEffect(() => {
    void refresh(true);
  }, [refresh]);

  // Adaptive polling. We read `info?.state` via a ref so the interval body
  // sees the latest value without recreating the interval on every flip
  // (which would otherwise leak a tick if `info?.state` changes mid-poll).
  const stateRef = React.useRef(info?.state);
  React.useEffect(() => {
    stateRef.current = info?.state;
  }, [info?.state]);
  React.useEffect(() => {
    const delay = stateRef.current === "awaiting" ? 3_000 : 30_000;
    const id = setInterval(() => {
      void refresh(stateRef.current === "awaiting");
    }, delay);
    return () => clearInterval(id);
    // We intentionally only re-create the interval when the bucket
    // (awaiting vs not) changes — the ref keeps the rate decision fresh
    // inside each tick.
  }, [info?.state === "awaiting", refresh]);

  async function startLogin() {
    setBusy("start");
    setNote("");
    try {
      const res = await fetch("/api/linkedin/login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "start" }),
      });
      const json = (await res.json()) as LoginInfo | { error?: string };
      if (!res.ok) throw new Error("error" in json && json.error ? json.error : `HTTP ${res.status}`);
      setInfo(json as LoginInfo);
    } catch (err) {
      setNote(`login start failed: ${(err as Error).message}`);
    } finally {
      setBusy(null);
    }
  }

  async function checkNow() {
    setBusy("check");
    setNote("");
    await refresh(true);
    setBusy(null);
  }

  const loggedIn = info?.loggedIn === true;
  const awaiting = info?.state === "awaiting";
  const failed = info?.state === "failed";
  const statusText = loggedIn ? "signed in" : awaiting ? "login window open" : failed ? "needs attention" : "not signed in";

  return (
    <Card>
      <CardHeader className="gap-3">
        <CardTitle>LinkedIn session</CardTitle>
        <Pill variant={loggedIn ? "ok" : awaiting ? "info" : failed ? "err" : profileConfigured ? "warn" : "default"}>
          {statusText}
        </Pill>
      </CardHeader>
      <CardContent className="grid gap-4 md:grid-cols-[1fr_auto] md:items-end">
        <div className="grid gap-2 text-sm text-ink-soft sm:grid-cols-3">
          <div>
            <div className="font-mono text-[10px] font-bold uppercase tracking-wider text-ink">Profile</div>
            <div>{profileConfigured ? "saved locally" : "not configured"}</div>
          </div>
          <div>
            <div className="font-mono text-[10px] font-bold uppercase tracking-wider text-ink">Updated</div>
            <div>{profileMtimeIso ? fmtRelative(profileMtimeIso) : "never"}</div>
          </div>
          <div>
            <div className="font-mono text-[10px] font-bold uppercase tracking-wider text-ink">Checked</div>
            <div>{info?.lastCheckAt ? fmtRelative(info.lastCheckAt) : "pending"}</div>
          </div>
          {(info?.message || note) && (
            <div className="sm:col-span-3 font-mono text-[11px] text-ink-mute">
              {note || info?.message}
            </div>
          )}
        </div>
        <div className="flex flex-wrap gap-2 md:justify-end">
          <Button
            size="sm"
            variant={loggedIn ? "default" : "primary"}
            disabled={busy === "start" || awaiting}
            onClick={loggedIn ? checkNow : startLogin}
          >
            {loggedIn ? "Recheck" : awaiting ? "Opening" : busy === "start" ? "Opening" : "Sign in once"}
          </Button>
          <Button
            size="sm"
            variant="default"
            disabled={busy === "check"}
            onClick={checkNow}
          >
            {busy === "check" ? "Checking" : "Check"}
          </Button>
        </div>
      </CardContent>
    </Card>
  );
}
