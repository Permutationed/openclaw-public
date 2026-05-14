// dashboard/src/components/MuteListPanel.tsx
"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { MuteEntry } from "@/lib/leads/types";
import { Button, Input } from "@/components/ui/primitives";

export function MuteListPanel() {
  const [mutes, setMutes] = useState<MuteEntry[]>([]);
  const [pattern, setPattern] = useState("");
  const [patternType, setPatternType] = useState<"sender" | "domain" | "regex">("domain");
  const [ttlHours, setTtlHours] = useState<string>("");
  const [err, setErr] = useState<string | null>(null);
  // E1-25: two-stage confirm before removing a mute entry.
  const [pendingRemoveId, setPendingRemoveId] = useState<number | null>(null);

  // E1-23: AbortController + alive ref so unmount during fetch doesn't setState
  // on a dead component.
  const aliveRef = useRef(true);
  const abortRef = useRef<AbortController | null>(null);
  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
      abortRef.current?.abort();
    };
  }, []);

  const refresh = useCallback(async () => {
    abortRef.current?.abort();
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    try {
      const res = await fetch("/api/leads/mute", { signal: ctrl.signal });
      const data = await res.json();
      if (!aliveRef.current || ctrl.signal.aborted) return;
      setMutes(data.mutes ?? []);
    } catch (e) {
      const isAbort = (e as { name?: string })?.name === "AbortError";
      if (!isAbort && aliveRef.current) {
        setErr(String((e as Error)?.message ?? e));
      }
    } finally {
      if (abortRef.current === ctrl) abortRef.current = null;
    }
  }, []);

  async function add(e: React.FormEvent) {
    e.preventDefault();
    if (!pattern.trim()) return;
    // E1-25: validate ttl numeric before submit; reject "abc" or NaN.
    let ttlValue: number | undefined;
    if (ttlHours.trim()) {
      const parsed = Number(ttlHours);
      if (!Number.isFinite(parsed) || parsed <= 0) {
        setErr("TTL hours must be a positive number.");
        return;
      }
      ttlValue = parsed;
    }
    setErr(null);
    try {
      // E1-24: check response status; surface server error and only clear inputs on success.
      const r = await fetch("/api/leads/mute", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          pattern: pattern.trim(),
          patternType,
          ttlHours: ttlValue,
        }),
      });
      if (!r.ok) {
        let msg = `mute http ${r.status}`;
        try {
          const j = await r.json();
          if (j?.error) msg = String(j.error);
        } catch {
          /* ignore */
        }
        if (aliveRef.current) setErr(msg);
        return;
      }
      if (aliveRef.current) {
        setPattern("");
        setTtlHours("");
      }
      await refresh();
    } catch (e) {
      if (aliveRef.current) setErr(String((e as Error)?.message ?? e));
    }
  }

  async function remove(id: number) {
    // E1-25: confirm destructive remove via two-stage button.
    if (pendingRemoveId !== id) {
      setPendingRemoveId(id);
      return;
    }
    setPendingRemoveId(null);
    await fetch("/api/leads/mute", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ remove: id }),
    });
    await refresh();
  }

  useEffect(() => { refresh(); }, [refresh]);

  return (
    <section className="border-2 border-ink bg-surface p-4 shadow-brut">
      <h2 className="mb-3 font-mono text-xs font-bold uppercase tracking-wider text-ink">Mute list</h2>
      {err && <div className="mb-2 text-xs text-red-400">{err}</div>}
      <form onSubmit={add} className="mb-3 flex flex-wrap gap-2">
        <Input value={pattern} onChange={(e) => setPattern(e.target.value)} placeholder="newsletter@x.com or domain.com or ^do-not-reply"
               className="min-w-0 flex-1 basis-64" />
        <select value={patternType} onChange={(e) => setPatternType(e.target.value as "sender" | "domain" | "regex")} className="border-2 border-ink bg-surface px-3 py-2 text-sm text-ink">
          <option value="domain">domain</option>
          <option value="sender">sender</option>
          <option value="regex">regex</option>
        </select>
        <Input value={ttlHours} onChange={(e) => setTtlHours(e.target.value)} placeholder="ttl hrs" className="w-28" />
        <Button type="submit" size="sm" variant="primary">Mute</Button>
      </form>
      <table className="w-full text-sm text-ink">
        <thead>
          <tr className="border-b-2 border-ink text-left font-mono text-[11px] uppercase tracking-wider text-ink-soft"><th>Pattern</th><th>Type</th><th>Expires</th><th></th></tr>
        </thead>
        <tbody>
          {mutes.map((m) => (
            <tr key={m.id} className="border-t border-border-soft">
              <td className="break-all py-2">{m.pattern}</td>
              <td>{m.patternType}</td>
              <td className="font-mono text-xs text-ink-soft">{m.expiresAt ?? "never"}</td>
              <td className="text-right"><Button onClick={() => remove(m.id)} size="sm" variant="ghost">{pendingRemoveId === m.id ? "confirm?" : "remove"}</Button></td>
            </tr>
          ))}
          {mutes.length === 0 && <tr><td colSpan={4} className="py-3 text-center font-mono text-xs text-ink-mute">No mutes</td></tr>}
        </tbody>
      </table>
    </section>
  );
}
