"use client";

import * as React from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { NAV_ITEMS } from "./nav-config";

const TITLES: Record<string, string> = {
  "/": "Home",
  "/leads": "Leads",
  "/email": "Email",
  "/history": "History",
  "/knowledge": "Knowledge",
  "/linkedin": "LinkedIn",
  "/settings": "Settings",
  "/voice": "Voice",
  "/x": "X",
};

function titleFor(pathname: string): string {
  if (TITLES[pathname]) return TITLES[pathname];
  for (const [k, v] of Object.entries(TITLES)) {
    if (k !== "/" && pathname.startsWith(k)) return v;
  }
  const tail = pathname.replace(/^\/+/, "").split("/")[0];
  return tail ? tail.charAt(0).toUpperCase() + tail.slice(1) : "Home";
}

const BUILD_SHA =
  (typeof process !== "undefined" &&
    (process.env.NEXT_PUBLIC_BUILD_SHA as string | undefined)) ||
  "local";
const BUILD_BRANCH =
  (typeof process !== "undefined" &&
    (process.env.NEXT_PUBLIC_BUILD_BRANCH as string | undefined)) ||
  "";
const BUILD_DATE =
  (typeof process !== "undefined" &&
    (process.env.NEXT_PUBLIC_BUILD_DATE as string | undefined)) ||
  "";

function buildTooltip(): string {
  const parts: string[] = [`build ${BUILD_SHA}`];
  if (BUILD_BRANCH) parts.push(BUILD_BRANCH);
  if (BUILD_DATE) parts.push(BUILD_DATE);
  parts.push("click to manage auto-deploy");
  return parts.join(" · ");
}

// BUG-E-9: previously seeded with "--:--:--" then replaced after mount, which
// caused a one-frame placeholder flash on first paint. Returning null until the
// client-side mount effect runs lets the consumer render an empty placeholder
// during SSR and the first client render, avoiding the hydration flash.
function useClock(): string | null {
  const [now, setNow] = React.useState<string | null>(null);
  React.useEffect(() => {
    setNow(new Date().toLocaleTimeString([], { hour12: false }));
    const id = setInterval(() => {
      setNow(new Date().toLocaleTimeString([], { hour12: false }));
    }, 1000);
    return () => clearInterval(id);
  }, []);
  return now;
}

export function TopBar() {
  const pathname = usePathname() ?? "/";
  const time = useClock();
  const title = titleFor(pathname);

  return (
    <div className="flex h-12 items-center justify-between border-b-2 border-ink bg-surface px-5">
      <div className="flex items-center gap-2 font-mono text-xs uppercase tracking-wider text-ink-mute">
        {/* Mobile-only nav menu — sidebar is hidden below lg, so this is
            the operator's only path to the other routes on phones/tablets.
            Native <details> avoids extra useState + outside-click code. */}
        <details className="lg:hidden relative">
          <summary className="list-none border-2 border-ink bg-surface px-2 py-0.5 text-ink cursor-pointer select-none">
            ☰ menu
          </summary>
          {/* BUG_AUDIT #063 / B#88 — the mobile menu used to be a
              hard-coded list that drifted behind the Sidebar (missing
              /origami and /drafts). Now both surfaces map over the same
              NAV registry in nav-config.ts so a new top-level route
              ships to mobile + desktop in one edit. */}
          <nav
            data-testid="mobile-nav-menu"
            className="absolute left-0 top-full mt-1 z-40 border-2 border-ink bg-surface shadow-brut min-w-[160px]"
          >
            {NAV_ITEMS.map((item, i) => (
              <Link
                key={item.href}
                className={
                  "block px-3 py-2 text-ink hover:bg-surface-2 no-underline " +
                  (i === NAV_ITEMS.length - 1
                    ? ""
                    : "border-b border-ink-mute")
                }
                href={item.href}
              >
                {item.label}
              </Link>
            ))}
          </nav>
        </details>
        <span>OpenClaw</span>
        <span className="mx-2 text-ink-mute">/</span>
        <span className="text-ink font-bold">{title}</span>
      </div>

      <div className="hidden md:flex items-center gap-2 font-mono text-xs text-ink-mute">
        <span>Press</span>
        <kbd>⌘</kbd>
        <kbd>K</kbd>
        <span>for command palette</span>
      </div>

      <div className="flex items-center gap-3 font-mono text-[10px] uppercase tracking-wider">
        <Link
          href="/settings?tab=advanced#auto-deploy"
          title={buildTooltip()}
          className="border-2 border-ink bg-surface px-2 py-0.5 text-ink hover:bg-surface-2 no-underline"
        >
          {BUILD_SHA}
        </Link>
        <span className="border-2 border-ink bg-surface px-2 py-0.5 text-ink-mute">
          MEM
        </span>
        <span
          className="border-2 border-ink bg-surface px-2 py-0.5 text-ink tabular-nums"
          data-testid="topbar-clock"
          aria-live="off"
        >
          {time ?? " "}
        </span>
      </div>
    </div>
  );
}
