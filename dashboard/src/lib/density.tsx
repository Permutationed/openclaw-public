"use client";
import { useEffect, useState } from "react";

export type Density = "comfortable" | "compact";
const STORAGE_KEY = "openclaw-density";

/**
 * Provider-less density hook — mirrors the no-FOUC pattern of useTheme but
 * stores state locally. Reads initial value from <html data-density>, which
 * is seeded by the inline NO_FOUC_SCRIPT in app/layout.tsx.
 *
 * `mounted` flips to true after the first effect runs, so consumers can
 * render the SSR-default value during the initial paint and only show the
 * persisted-prefs UI once we know the client value matches what the
 * server rendered. Without this, /settings could display "comfortable"
 * radio selected during SSR and then snap to "compact" after hydration.
 */
export function useDensity(): {
  density: Density;
  setDensity: (d: Density) => void;
  mounted: boolean;
} {
  const [density, setDensityState] = useState<Density>("comfortable");
  const [mounted, setMounted] = useState(false);

  useEffect(() => {
    // Read the persisted value from the DOM (seeded by NO_FOUC_SCRIPT)
    // after mount so SSR rendered the default and the post-hydration
    // render picks up the actual setting.
    const fromAttr = document.documentElement.getAttribute("data-density");
    if (fromAttr === "compact") setDensityState("compact");
    setMounted(true);
  }, []);

  useEffect(() => {
    if (!mounted) return;
    document.documentElement.setAttribute("data-density", density);
  }, [density, mounted]);

  // E2-3: subscribe to storage events so density changes in another tab
  // propagate here without a reload.
  useEffect(() => {
    if (typeof window === "undefined") return;
    const onStorage = (e: StorageEvent) => {
      if (e.key !== STORAGE_KEY) return;
      const next = e.newValue === "compact" ? "compact" : "comfortable";
      setDensityState(next);
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, []);

  const setDensity = (d: Density) => {
    setDensityState(d);
    document.documentElement.setAttribute("data-density", d);
    try { localStorage.setItem(STORAGE_KEY, d); } catch {}
  };

  return { density, setDensity, mounted };
}
