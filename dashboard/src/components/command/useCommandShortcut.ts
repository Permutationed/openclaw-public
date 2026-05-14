"use client";
import { useEffect, useRef } from "react";

/**
 * Wires ⌘K / Ctrl-K to toggle the palette and Escape to close it.
 *
 * `setOpen` is called as a state-updater on ⌘K (toggle), as `false` on
 * Escape. The Escape branch is gated on `open` so layered modals don't
 * fight each other (and we don't preventDefault when nothing is open).
 */
export function useCommandShortcut(
  setOpen: (updater: ((prev: boolean) => boolean) | boolean) => void,
  open: boolean = false,
) {
  // Read the latest `open` from a ref inside the listener, so we don't
  // recreate the listener on every render.
  const openRef = useRef(open);
  useEffect(() => {
    openRef.current = open;
  }, [open]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    function onKey(e: KeyboardEvent) {
      // Accept either modifier — on macOS browsers send metaKey, others ctrlKey.
      // Accepting both means the shortcut works regardless of UA platform
      // detection (which is unreliable in headless / containerized envs).
      const mod = e.metaKey || e.ctrlKey;
      if (mod && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setOpen((prev) => !prev);
        return;
      }
      if (e.key === "Escape" && openRef.current && !e.defaultPrevented) {
        setOpen(false);
      }
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [setOpen]);
}
