"use client";
import * as React from "react";
import { cn } from "@/lib/utils";

export type TickerItem = {
  time: string;
  text: string;
  /** Stable key (timestamp + payload hash). Prepend lists need a stable
   *  id so React doesn't mis-reconcile when items shift indices. */
  id?: string;
};

export type TickerProps = {
  items?: TickerItem[];
  className?: string;
  /** SSE endpoint. Override for tests; pass `null` to disable streaming. */
  src?: string | null;
};

const MAX_ITEMS = 12;

function fmtTime(ts: number): string {
  const d = new Date(ts);
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}

type AuditEventLike = {
  ts?: number;
  what?: string;
  kind?: string;
};

function hashString(s: string): string {
  // Tiny non-crypto FNV-1a — collisions are fine, we only need stability.
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(36);
}

function fromEvent(raw: unknown): TickerItem | null {
  if (!raw || typeof raw !== "object") return null;
  const e = raw as AuditEventLike;
  const text = e.kind && e.what ? `${e.kind.toLowerCase()} · ${e.what}` : e.what;
  if (!text) return null;
  const ts = typeof e.ts === "number" ? e.ts : 0;
  return {
    time: ts ? fmtTime(ts) : "--:--",
    text,
    id: `${ts}-${hashString(text)}`,
  };
}

export function Ticker({
  items: seed,
  className,
  src = "/api/events/stream",
}: TickerProps) {
  const [items, setItems] = React.useState<TickerItem[]>(seed ?? []);
  const [paused, setPaused] = React.useState(false);
  const rootRef = React.useRef<HTMLDivElement | null>(null);

  // Subscribe to SSE.
  React.useEffect(() => {
    if (typeof window === "undefined") return;
    if (!src) return;
    if (typeof EventSource === "undefined") return;

    let es: EventSource | null = null;
    try {
      es = new EventSource(src);
    } catch {
      return;
    }
    const onMessage = (ev: MessageEvent<string>) => {
      try {
        const parsed = JSON.parse(ev.data) as unknown;
        const item = fromEvent(parsed);
        if (!item) return;
        setItems((prev) => {
          // Newest at the front, capped at MAX_ITEMS.
          const next = [item, ...prev];
          return next.slice(0, MAX_ITEMS);
        });
      } catch {
        /* ignore malformed payload */
      }
    };
    const onError = () => {
      // Surface the live-feed status to the user via a synthetic ticker
      // entry so a stalled Ticker isn't silently misleading.
      setItems((prev) => {
        const synthetic: TickerItem = {
          time: fmtTime(Date.now()),
          text: "live feed: reconnecting…",
          id: `feed-error-${Date.now()}`,
        };
        // Avoid spamming if we already inserted a synthetic recently.
        if (prev[0]?.text === synthetic.text) return prev;
        return [synthetic, ...prev].slice(0, MAX_ITEMS);
      });
    };
    es.addEventListener("message", onMessage);
    es.addEventListener("error", onError);
    return () => {
      es?.removeEventListener("message", onMessage);
      es?.removeEventListener("error", onError);
      es?.close();
    };
  }, [src]);

  // Pause animation when offscreen via IntersectionObserver.
  React.useEffect(() => {
    if (typeof window === "undefined") return;
    if (typeof IntersectionObserver === "undefined") return;
    const el = rootRef.current;
    if (!el) return;
    const obs = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          setPaused(!entry.isIntersecting);
        }
      },
      { threshold: 0 },
    );
    obs.observe(el);
    return () => obs.disconnect();
  }, []);

  // Honor prefers-reduced-motion AND user opt-in (data-motion="reduced").
  // Both are also enforced via CSS, but pausing here keeps the JS state in sync.
  React.useEffect(() => {
    if (typeof window === "undefined") return;
    const mq = window.matchMedia?.("(prefers-reduced-motion: reduce)");
    const update = () => {
      const userReduced =
        document.documentElement.getAttribute("data-motion") === "reduced";
      // Symmetric: also UN-pause when motion is restored. Previously this
      // only ever set paused=true, so toggling reduce-motion off left the
      // ticker frozen permanently. Drive both directions from the same
      // source of truth.
      setPaused(Boolean(userReduced || mq?.matches));
    };
    update();
    mq?.addEventListener?.("change", update);
    // React to the html data-motion attr changing.
    const obs = new MutationObserver(update);
    obs.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-motion"],
    });
    return () => {
      mq?.removeEventListener?.("change", update);
      obs.disconnect();
    };
  }, []);

  const display = items.length > 0 ? items : (seed ?? []);

  return (
    <div
      ref={rootRef}
      className={cn(
        "bg-accent text-accent-fg border-b-2 border-ink overflow-hidden whitespace-nowrap py-1.5 font-mono text-xs",
        className,
      )}
    >
      <div
        data-ticker-track
        data-paused={paused ? "true" : undefined}
        className={cn(
          "inline-block animate-brut-scroll will-change-transform",
          paused && "[animation-play-state:paused]",
        )}
      >
        {display.map((item, i) => (
          <span key={item.id ?? `${item.time}-${i}`} className="mx-6">
            <span className="font-bold">{item.time}</span>
            <span className="mx-2 opacity-70">•</span>
            <span>{item.text}</span>
          </span>
        ))}
        {/* Second copy so the marquee animation (which translates by 50%)
            loops seamlessly. Without this duplicate the track had visible
            empty space + a visible pop at the wrap point. aria-hidden so
            screen readers don't see content twice. */}
        <span aria-hidden="true">
          {display.map((item, i) => (
            <span key={`dup-${item.id ?? `${item.time}-${i}`}`} className="mx-6">
              <span className="font-bold">{item.time}</span>
              <span className="mx-2 opacity-70">•</span>
              <span>{item.text}</span>
            </span>
          ))}
        </span>
      </div>
    </div>
  );
}
