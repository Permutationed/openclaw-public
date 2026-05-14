"use client";
import { useEffect, useState } from "react";

export type MotionPref = "system" | "reduced";
const STORAGE_KEY = "openclaw-motion";

/**
 * Provider-less motion hook — mirrors the no-FOUC pattern of useTheme/useDensity.
 * Reads initial value from <html data-motion>, which is seeded by the inline
 * NO_FOUC_SCRIPT in app/layout.tsx. Setting "reduced" applies via the
 * data-motion attribute, which CSS uses to suppress hover transforms and
 * ticker animation.
 *
 * Note: prefers-reduced-motion is also honored at the CSS level (see
 * brutalist.css). This hook layers on top so users can opt-in via Settings
 * even when their OS doesn't.
 */
export function useReducedMotion(): {
  motion: MotionPref;
  setMotion: (m: MotionPref) => void;
  reduced: boolean;
  mounted: boolean;
} {
  // Render the SSR default first, then read the persisted DOM attribute
  // post-mount so /settings doesn't show "system" briefly before snapping
  // to "reduced".
  const [motion, setMotionState] = useState<MotionPref>("system");
  const [mounted, setMounted] = useState(false);
  const [systemReduced, setSystemReduced] = useState<boolean>(false);

  useEffect(() => {
    const fromAttr = document.documentElement.getAttribute("data-motion");
    if (fromAttr === "reduced") setMotionState("reduced");
    if (typeof window !== "undefined" && window.matchMedia) {
      setSystemReduced(window.matchMedia("(prefers-reduced-motion: reduce)").matches);
    }
    setMounted(true);
  }, []);

  useEffect(() => {
    if (typeof window === "undefined" || !window.matchMedia) return;
    const mq = window.matchMedia("(prefers-reduced-motion: reduce)");
    const onChange = () => setSystemReduced(mq.matches);
    // E2-5: prefer the modern addEventListener; fall back to the legacy
    // addListener API for Safari < 14 instead of silently no-op'ing.
    if (typeof mq.addEventListener === "function") {
      mq.addEventListener("change", onChange);
      return () => mq.removeEventListener("change", onChange);
    }
    // Legacy MediaQueryList interface
    const legacy = mq as unknown as {
      addListener?: (cb: (ev: MediaQueryListEvent) => void) => void;
      removeListener?: (cb: (ev: MediaQueryListEvent) => void) => void;
    };
    if (typeof legacy.addListener === "function") {
      legacy.addListener(onChange);
      return () => {
        if (typeof legacy.removeListener === "function") {
          legacy.removeListener(onChange);
        }
      };
    }
    return () => {
      /* nothing to clean up */
    };
  }, []);

  useEffect(() => {
    if (!mounted) return;
    document.documentElement.setAttribute("data-motion", motion);
  }, [motion, mounted]);

  // E2-5: cross-tab sync via storage events.
  useEffect(() => {
    if (typeof window === "undefined") return;
    const onStorage = (e: StorageEvent) => {
      if (e.key !== STORAGE_KEY) return;
      const next: MotionPref = e.newValue === "reduced" ? "reduced" : "system";
      setMotionState(next);
      document.documentElement.setAttribute("data-motion", next);
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, []);

  const setMotion = (m: MotionPref) => {
    setMotionState(m);
    document.documentElement.setAttribute("data-motion", m);
    try {
      localStorage.setItem(STORAGE_KEY, m);
    } catch {}
  };

  const reduced = motion === "reduced" || systemReduced;
  return { motion, setMotion, reduced, mounted };
}
