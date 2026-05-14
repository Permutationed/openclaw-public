"use client";
import * as React from "react";
import { Button, Textarea } from "@/components/ui/primitives";

type Mode = "off" | "ask" | "auto";

interface PermissionStatus {
  mode: Mode;
  effectiveMode: Mode;
  automationAccess: "unknown" | "granted" | "denied";
  allowlist: string[];
  anomalyBrake: { disabledUntil: string | null; recentGrants: number[] };
  watching: number;
  recentEvents: Array<{
    id?: number;
    ts: number;
    kind: string;
    what: string;
  }>;
}

export function PermissionToggle() {
  const [status, setStatus] = React.useState<PermissionStatus | null>(null);
  const [allowlistText, setAllowlistText] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  const [err, setErr] = React.useState<string | null>(null);

  // previously every refresh wrote `setAllowlistText(...)`,
  // clobbering whatever the user had typed but not yet saved. Mode
  // changes and "Test access" both trigger refresh, so an unsaved edit
  // could disappear under the user's hands. Track a "dirty" flag and
  // only hydrate the textarea on first load (or after an explicit
  // applyAllowlist that clears the dirty bit).
  const allowlistDirtyRef = React.useRef(false);
  const refresh = React.useCallback(async () => {
    setErr(null);
    try {
      const r = await fetch("/api/permission", { cache: "no-store" });
      const j = (await r.json()) as PermissionStatus;
      if (!r.ok) throw new Error("fetch failed");
      setStatus(j);
      if (!allowlistDirtyRef.current) {
        setAllowlistText(j.allowlist.join("\n"));
      }
    } catch (e) {
      setErr((e as Error).message);
    }
  }, []);

  React.useEffect(() => {
    void refresh();
  }, [refresh]);

  async function applyMode(mode: Mode) {
    setBusy(true);
    setErr(null);
    try {
      // E1-28: check response status; surface server error so a silently
      // failed mode change doesn't leave the user thinking they enabled "auto".
      const r = await fetch("/api/permission", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ mode }),
      });
      if (!r.ok) {
        let msg = `mode http ${r.status}`;
        try {
          const j = await r.json();
          if (j?.error) msg = String(j.error);
        } catch {
          /* ignore */
        }
        setErr(msg);
      }
      await refresh();
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function applyAllowlist() {
    const list = allowlistText
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    setBusy(true);
    try {
      const r = await fetch("/api/permission", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ allowlist: list }),
      });
      // only clear the dirty flag if the save
      // actually succeeded. A failing PUT followed by a refresh that
      // re-hydrates the textarea would otherwise discard the user's
      // unsaved edits — exactly the problem we're trying to prevent.
      if (r.ok) {
        allowlistDirtyRef.current = false;
        await refresh();
      } else {
        const j = await r.json().catch(() => ({} as { error?: string }));
        setErr(j.error ?? `save failed: HTTP ${r.status}`);
      }
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function testAccess() {
    setBusy(true);
    setErr(null);
    try {
      // E1-29: surface failures so the user can distinguish "tested and
      // still denied" from "test request never reached the server".
      const r = await fetch("/api/permission", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "test-automation-access" }),
      });
      if (!r.ok) {
        let msg = `test-access http ${r.status}`;
        try {
          const j = await r.json();
          if (j?.error) msg = String(j.error);
        } catch {
          /* ignore */
        }
        setErr(msg);
      }
      await refresh();
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  if (!status) {
    return (
      <div
        className="border-2 border-ink bg-surface p-4 shadow-brut"
        data-testid="permission-toggle"
      >
        {err ? <span className="text-err">{err}</span> : "Loading…"}
      </div>
    );
  }

  return (
    <div
      data-testid="permission-toggle"
      className="border-2 border-ink bg-surface p-4 shadow-brut space-y-3"
    >
      <h2 className="font-mono text-xs font-bold uppercase tracking-wider">
        Permission watcher
      </h2>

      {status.automationAccess === "denied" ? (
        <div className="border border-err bg-surface-2 p-2 text-sm text-err">
          macOS Automation access denied — AX-clicking will fail. Grant in
          System Settings → Privacy & Security → Automation, then click
          "Test access".
        </div>
      ) : null}

      <div className="flex flex-wrap items-center gap-2">
        {(["off", "ask", "auto"] as const).map((m) => (
          <Button
            key={m}
            size="sm"
            variant={status.mode === m ? "primary" : "default"}
            disabled={busy}
            onClick={() => void applyMode(m)}
          >
            {m}
          </Button>
        ))}
        <span className="font-mono text-[11px] text-ink-soft ml-2">
          effective: {status.effectiveMode} · watching: {status.watching} ·
          access: {status.automationAccess}
        </span>
        <Button
          size="sm"
          variant="ghost"
          disabled={busy}
          onClick={() => void testAccess()}
          className="ml-auto"
        >
          Test access
        </Button>
      </div>

      <div>
        <label
          htmlFor="permission-allowlist"
          className="font-mono text-[11px] uppercase tracking-wider text-ink-soft"
        >
          Auto-allow allowlist (one bundle id per line)
        </label>
        <Textarea
          id="permission-allowlist"
          value={allowlistText}
          onChange={(e) => {
            allowlistDirtyRef.current = true;
            setAllowlistText(e.target.value);
          }}
          rows={5}
          className="font-mono text-xs"
        />
        <Button
          size="sm"
          disabled={busy}
          onClick={() => void applyAllowlist()}
          className="mt-2"
        >
          Save allowlist
        </Button>
      </div>

      {status.anomalyBrake.disabledUntil ? (
        <div className="border border-ink bg-surface-2 px-3 py-2 font-mono text-[11px]">
          ⚠️ anomaly brake active until {status.anomalyBrake.disabledUntil}
        </div>
      ) : null}

      <div>
        <div className="font-mono text-[11px] uppercase tracking-wider text-ink-soft">
          Recent permission events
        </div>
        {status.recentEvents.length === 0 ? (
          <div className="font-mono text-[11px] text-ink-mute">
            No permission events yet.
          </div>
        ) : (
          <table className="w-full font-mono text-[11px]">
            <thead className="text-ink-soft">
              <tr>
                <th className="text-left">when</th>
                <th className="text-left">kind</th>
                <th className="text-left">what</th>
              </tr>
            </thead>
            <tbody>
              {status.recentEvents.map((e) => (
                <tr key={e.id ?? e.ts}>
                  <td>{new Date(e.ts).toLocaleTimeString()}</td>
                  <td>{e.kind}</td>
                  <td className="truncate">{e.what}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
}
