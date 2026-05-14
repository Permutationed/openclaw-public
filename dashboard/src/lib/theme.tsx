"use client";
import { createContext, useContext, useEffect, useState, type ReactNode } from "react";

export type Theme = "b" | "c";
// must match the literal in app/layout.tsx no-FOUC inline script
const STORAGE_KEY = "openclaw-theme";

type Ctx = { theme: Theme; setTheme: (t: Theme) => void };
const ThemeCtx = createContext<Ctx | null>(null);

export function ThemeProvider({
  children,
  defaultTheme = "b",
}: {
  children: ReactNode;
  defaultTheme?: Theme;
}) {
  // Read from data-theme (set by no-FOUC inline script before React mounts).
  // Falls back to defaultTheme when the attribute isn't present (e.g. tests/SSR).
  const [theme, setThemeState] = useState<Theme>(() => {
    if (typeof document === "undefined") return defaultTheme;
    const fromAttr = document.documentElement.getAttribute("data-theme");
    return fromAttr === "c" ? "c" : "b";
  });

  // Defensively (re)write the attribute — idempotent with the inline script.
  useEffect(() => {
    document.documentElement.setAttribute("data-theme", theme);
  }, [theme]);

  // E2-4: subscribe to storage events so theme changes propagate across tabs.
  useEffect(() => {
    if (typeof window === "undefined") return;
    const onStorage = (e: StorageEvent) => {
      if (e.key !== STORAGE_KEY) return;
      const next: Theme = e.newValue === "c" ? "c" : "b";
      setThemeState(next);
      document.documentElement.setAttribute("data-theme", next);
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, []);

  const setTheme = (t: Theme) => {
    setThemeState(t);
    document.documentElement.setAttribute("data-theme", t);
    try { localStorage.setItem(STORAGE_KEY, t); } catch {}
  };

  return <ThemeCtx.Provider value={{ theme, setTheme }}>{children}</ThemeCtx.Provider>;
}

export function useTheme(): Ctx {
  const ctx = useContext(ThemeCtx);
  if (!ctx) throw new Error("useTheme must be used inside <ThemeProvider>");
  return ctx;
}
