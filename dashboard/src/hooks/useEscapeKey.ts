"use client";
import { useEffect } from "react";

export function useEscapeKey(onEscape: () => void, opts: { active?: boolean } = {}) {
  const active = opts.active !== false;
  useEffect(() => {
    if (!active) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onEscape();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [active, onEscape]);
}
