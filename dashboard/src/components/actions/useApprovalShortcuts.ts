"use client";
import * as React from "react";

export type ApprovalShortcutHandlers = {
  next?: () => void;
  prev?: () => void;
  approve?: () => void;
  reject?: () => void;
  edit?: () => void;
  defer?: () => void;
  help?: () => void;
};

// `?` is intentionally NOT bound: the browser/screen-reader use it for
// quick-find, and we don't surface a help dialog for it. Callers can
// pass `help` and wire `?` themselves (scoped to a help dialog) if needed.
const KEY_MAP: Record<string, keyof ApprovalShortcutHandlers> = {
  j: "next",
  k: "prev",
  y: "approve",
  n: "reject",
  e: "edit",
  d: "defer",
};

function isEditableTarget(target: EventTarget | null): boolean {
  if (!target || !(target instanceof Element)) return false;
  const tag = target.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  if ((target as HTMLElement).isContentEditable) return true;
  return false;
}

// Sentinel for callers that want to register the slot but treat it as
// "not actually wired" — pressing the corresponding key is a no-op and
// won't preventDefault the browser's behavior.
function isNoop(fn: unknown): boolean {
  if (typeof fn !== "function") return true;
  // A function with no body and no arguments serializes to roughly
  // "() => {}" or "function () {}". Inspect the body between the last
  // "{" and matching "}" — if it's effectively empty, treat as noop.
  // This is best-effort; callers that wire a real handler will produce
  // a non-empty source.
  const src = Function.prototype.toString.call(fn);
  const open = src.indexOf("{");
  const close = src.lastIndexOf("}");
  if (open < 0 || close <= open) {
    // Single-expression arrow like `() => doX()` — definitely not noop.
    return false;
  }
  const body = src.slice(open + 1, close).trim();
  return body.length === 0;
}

export function useApprovalShortcuts(handlers: ApprovalShortcutHandlers) {
  // Refs so that re-renders that swap function identities don't tear off the
  // single keydown listener.
  const ref = React.useRef(handlers);
  React.useEffect(() => {
    ref.current = handlers;
  }, [handlers]);

  React.useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (isEditableTarget(e.target)) return;
      const action = KEY_MAP[e.key];
      if (!action) return;
      const fn = ref.current[action];
      if (typeof fn !== "function") return;
      // Skip noop handlers so we don't silently swallow the keystroke.
      if (isNoop(fn)) return;
      e.preventDefault();
      fn();
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
}
