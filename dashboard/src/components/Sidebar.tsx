"use client";

import * as React from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { cn } from "@/lib/utils";
import { useAbortablePoll } from "@/hooks/useAbortablePoll";
import { NAV } from "./nav-config";

type GatewayStatus = "ok" | "warn" | "error" | "unknown";

// E1-9: Routes match by exact href OR by `${href}/` prefix. This deliberately
// rejects sibling routes whose name shares a prefix (e.g. /linkedin vs
// /linkedin-connections) — the trailing slash forces a path-segment boundary.
// New top-level routes must use distinct first path segments. Single-letter
// routes like /x are fragile to future expansion (e.g. /xy would need a new
// segment, not a shared prefix); keep nav hrefs as full path segments.
function isActive(pathname: string, href: string): boolean {
  if (href === "/") return pathname === "/";
  return pathname === href || pathname.startsWith(href + "/");
}

export function Sidebar() {
  const pathname = usePathname() ?? "/";
  const [gateway, setGateway] = React.useState<GatewayStatus>("unknown");
  const [port, setPort] = React.useState<string>("—");
  const [latency, setLatency] = React.useState<string>("—");
  const [uptime, setUptime] = React.useState<string>("—");

  useAbortablePoll<{ ok: boolean; json: unknown; dt: number }>({
    fetcher: async (signal) => {
      const t0 = performance.now();
      const r = await fetch("/api/health", { cache: "no-store", signal });
      const dt = Math.round(performance.now() - t0);
      if (!r.ok) return { ok: false, json: null, dt };
      const json = await r.json();
      return { ok: true, json, dt };
    },
    intervalMs: 8000,
    pauseWhenHidden: true,
    onSuccess: ({ ok, json, dt }) => {
      if (!ok) {
        setGateway("error");
        setLatency("—");
        return;
      }
      const j = json as { gateway?: string; port?: number | string; uptime?: number | string } | null;
      const s = j?.gateway;
      setGateway(
        s === "connected" ? "ok" : s === "disconnected" ? "error" : "unknown",
      );
      setLatency(`${dt}ms`);
      if (typeof j?.port === "number" || typeof j?.port === "string") {
        setPort(String(j.port));
      }
      if (typeof j?.uptime === "number" || typeof j?.uptime === "string") {
        setUptime(String(j.uptime));
      }
    },
    onError: () => {
      // E1-8: clear port/uptime on error too — leaving them at the last
      // good value misleads the operator into thinking the gateway is up.
      setGateway("error");
      setLatency("—");
      setPort("—");
      setUptime("—");
    },
  });

  return (
    <aside className="hidden lg:flex w-[240px] shrink-0 flex-col border-r-2 border-ink bg-surface-2">
      <div className="px-5 pt-5 pb-6 border-b-2 border-ink">
        <div className="flex items-baseline gap-1.5">
          <span className="font-mono text-lg font-extrabold tracking-tight text-ink">
            OPENCLAW
          </span>
          <sup className="font-mono text-[10px] font-bold uppercase tracking-wider text-accent">
            v1
          </sup>
        </div>
      </div>

      <nav data-sidebar-nav className="flex-1 px-3 pt-4 overflow-y-auto">
        {NAV.map((section) => (
          <div key={section.label} className="mb-5">
            <div className="px-2 mb-2 font-mono text-[10px] font-semibold uppercase tracking-[0.1em] text-ink-mute">
              // {section.label}
            </div>
            <div className="flex flex-col">
              {section.items.map((item) => {
                const active = isActive(pathname, item.href);
                return (
                  <Link
                    key={item.href}
                    href={item.href}
                    data-active={active ? "true" : undefined}
                    className={cn(
                      "flex items-center justify-between px-3 py-2 mb-1.5 font-mono text-xs font-bold uppercase tracking-wider border-2 border-transparent transition-[box-shadow,transform] duration-75",
                      active
                        ? "bg-ink text-white shadow-brut-acc theme-c:bg-accent"
                        : "text-ink hover:bg-surface",
                    )}
                  >
                    <span>{item.label}</span>
                  </Link>
                );
              })}
            </div>
          </div>
        ))}
      </nav>

      <div className="m-3 border-2 border-ink bg-surface shadow-brut p-3 font-mono text-xs">
        <div className="flex justify-between">
          <span className="text-ink-mute uppercase tracking-wider">Gateway</span>
          <span
            className={cn(
              gateway === "ok" && "text-ok",
              gateway === "error" && "text-err",
              gateway === "warn" && "text-warn",
              gateway === "unknown" && "text-ink-mute",
              "uppercase",
            )}
          >
            {gateway}
          </span>
        </div>
        <div className="flex justify-between mt-1">
          <span className="text-ink-mute uppercase tracking-wider">Port</span>
          <span className="text-ink tabular-nums">{port}</span>
        </div>
        <div className="flex justify-between mt-1">
          <span className="text-ink-mute uppercase tracking-wider">Latency</span>
          <span className="text-ink tabular-nums">{latency}</span>
        </div>
        <div className="flex justify-between mt-1">
          <span className="text-ink-mute uppercase tracking-wider">Uptime</span>
          <span className="text-ink tabular-nums">{uptime}</span>
        </div>
      </div>
    </aside>
  );
}
