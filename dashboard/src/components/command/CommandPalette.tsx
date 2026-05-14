"use client";
import * as React from "react";
import { useRouter } from "next/navigation";
import { cn } from "@/lib/utils";
import {
  ALL_COMMANDS,
  GROUP_LABELS,
  GROUP_ORDER,
  matchCommands,
  type Command,
  type CommandGroup,
} from "./commandRegistry";
import { useCommandShortcut } from "./useCommandShortcut";

export function CommandPalette() {
  const [open, setOpen] = React.useState(false);
  const [query, setQuery] = React.useState("");
  const [selected, setSelected] = React.useState(0);
  const router = useRouter();
  const inputRef = React.useRef<HTMLInputElement | null>(null);

  useCommandShortcut(setOpen, open);

  React.useEffect(() => {
    if (open) {
      setQuery("");
      setSelected(0);
      // Focus input after the modal mounts
      const id = window.setTimeout(() => inputRef.current?.focus(), 0);
      return () => window.clearTimeout(id);
    }
  }, [open]);

  const flat = React.useMemo(
    () => matchCommands(query, ALL_COMMANDS),
    [query],
  );

  // Group flat results back into ordered sections
  const grouped = React.useMemo(() => {
    const out: Record<CommandGroup, Command[]> = {
      actions: [],
      pages: [],
      directives: [],
      knowledge: [],
    };
    for (const c of flat) out[c.group].push(c);
    return out;
  }, [flat]);

  // Linear list in display order — used for keyboard nav
  const ordered = React.useMemo(() => {
    const list: Command[] = [];
    for (const g of GROUP_ORDER) list.push(...grouped[g]);
    return list;
  }, [grouped]);

  // Only clamp `selected` when the underlying list shrinks past the
  // current index. We previously also reset to 0 on every onChange of
  // the input, which broke arrow-up/down nav for users who scrolled
  // through results then refined the query.
  React.useEffect(() => {
    if (selected >= ordered.length) setSelected(Math.max(0, ordered.length - 1));
  }, [ordered.length, selected]);

  const runCommand = React.useCallback(
    (cmd: Command) => {
      setOpen(false);
      if (cmd.action) {
        void cmd.action();
        return;
      }
      if (cmd.href) {
        router.push(cmd.href);
        return;
      }
      if (cmd.directive) {
        // Phase 5 wires directives to /api/chat. For now, log + dispatch a
        // CustomEvent so other parts of the dashboard can listen if they
        // want to.
        // eslint-disable-next-line no-console
        console.log("[command-palette] directive:", cmd.directive);
        if (typeof window !== "undefined") {
          window.dispatchEvent(
            new CustomEvent("openclaw:directive", { detail: cmd.directive }),
          );
        }
      }
    },
    [router],
  );

  function onKeyDown(e: React.KeyboardEvent<HTMLDivElement>) {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setSelected((s) => Math.min(ordered.length - 1, s + 1));
      return;
    }
    if (e.key === "ArrowUp") {
      e.preventDefault();
      setSelected((s) => Math.max(0, s - 1));
      return;
    }
    if (e.key === "Enter") {
      e.preventDefault();
      const cmd = ordered[selected];
      if (cmd) runCommand(cmd);
    }
  }

  if (!open) return null;

  let runningIndex = 0;

  return (
    <div
      className="fixed inset-0 z-50 bg-ink/40 flex items-start justify-center pt-32 px-6"
      onClick={() => setOpen(false)}
      role="presentation"
    >
      {/* Focus-trap sentinel: tabbing past the bottom of the dialog
          wraps to the input, and shift-tabbing past the top wraps to
          the last interactive element inside. Without this, focus
          escapes the modal into the page underneath. */}
      <span
        tabIndex={0}
        aria-hidden="true"
        onFocus={() => inputRef.current?.focus()}
      />
      <div
        className="max-w-2xl w-full bg-surface border-2 border-ink shadow-brut-lg"
        onClick={(e) => e.stopPropagation()}
        onKeyDown={onKeyDown}
        role="dialog"
        aria-label="Command palette"
        aria-modal="true"
      >
        {/* Header */}
        <div className="flex items-center gap-3 border-b-2 border-ink px-4 py-3">
          <span className="font-mono text-xs font-bold uppercase tracking-wider text-ink-mute">
            ⌘K
          </span>
          <input
            ref={inputRef}
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              // Don't reset `selected` here — the clamp effect above
              // handles the case where the list shrinks past the current
              // index. Resetting on every keystroke broke arrow-key nav.
            }}
            placeholder="Type to filter commands…"
            aria-label="Filter commands"
            // BUG_AUDIT #096 — wire combobox semantics so screen readers
            // announce the active option as the user arrows through.
            role="combobox"
            aria-expanded="true"
            aria-controls="command-palette-listbox"
            aria-autocomplete="list"
            aria-activedescendant={
              ordered[selected] ? `cmd-opt-${ordered[selected].id}` : undefined
            }
            className="flex-1 bg-transparent border-0 outline-none font-sans text-base text-ink placeholder:text-ink-mute focus:outline-none focus:ring-0"
          />
          <span className="font-mono text-[10px] uppercase tracking-wider text-ink-mute">
            esc to close
          </span>
        </div>

        {/* Body — BUG_AUDIT #096: outer container is the listbox; each
            command row is a semantic option with aria-selected so screen
            readers announce the active item. The combobox above ties to
            this via aria-controls + aria-activedescendant. */}
        <div
          id="command-palette-listbox"
          role="listbox"
          aria-label="Commands"
          className="max-h-[60vh] overflow-y-auto py-2"
        >
          {ordered.length === 0 ? (
            <div className="px-5 py-6 font-mono text-xs text-ink-mute">
              No commands match.
            </div>
          ) : (
            GROUP_ORDER.map((g) => {
              const items = grouped[g];
              if (items.length === 0) return null;
              return (
                <div key={g} role="group" aria-label={GROUP_LABELS[g]} className="mb-1">
                  <div className="lbl px-5 py-1.5">{GROUP_LABELS[g]}</div>
                  {items.map((cmd) => {
                    const idx = runningIndex++;
                    const isSelected = idx === selected;
                    return (
                      <div
                        key={cmd.id}
                        id={`cmd-opt-${cmd.id}`}
                        role="option"
                        aria-selected={isSelected}
                        data-selected={isSelected ? "true" : undefined}
                        onMouseEnter={() => setSelected(idx)}
                        onClick={() => runCommand(cmd)}
                        className={cn(
                          "px-5 py-2.5 flex justify-between items-center text-sm cursor-pointer",
                          isSelected
                            ? "bg-accent text-accent-fg"
                            : "hover:bg-accent hover:text-accent-fg",
                        )}
                      >
                        <span className="flex items-center gap-3 min-w-0">
                          {cmd.icon ? (
                            <span className="font-mono text-xs w-4 inline-block">
                              {cmd.icon}
                            </span>
                          ) : null}
                          <span className="truncate">{cmd.title}</span>
                        </span>
                        {cmd.hint ? (
                          <span className="font-mono text-[10px] uppercase tracking-wider opacity-70 ml-3 shrink-0">
                            {cmd.hint}
                          </span>
                        ) : null}
                      </div>
                    );
                  })}
                </div>
              );
            })
          )}
        </div>
      </div>
      {/* Focus-trap sentinel mirroring the top one. */}
      <span
        tabIndex={0}
        aria-hidden="true"
        onFocus={() => inputRef.current?.focus()}
      />
    </div>
  );
}
