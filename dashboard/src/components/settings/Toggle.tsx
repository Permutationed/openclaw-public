"use client";
import { cn } from "@/lib/utils";

export type ToggleProps = {
  checked: boolean;
  onChange: (next: boolean) => void;
  ariaLabel?: string;
  disabled?: boolean;
  className?: string;
};

/**
 * Brutalist toggle — 60×30 hard-edge box with a 28×26 inner block that slides
 * 28px to the right when on. Inner is `bg-ink` off, `bg-accent` on.
 */
export function Toggle({
  checked,
  onChange,
  ariaLabel,
  disabled,
  className,
}: ToggleProps) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={ariaLabel}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={cn(
        "relative inline-block bg-surface-2 border-2 border-ink cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed",
        className,
      )}
      style={{ width: 60, height: 30 }}
    >
      <span
        aria-hidden
        className={cn(
          "absolute top-0 left-0 transition-transform duration-100",
          checked ? "bg-accent" : "bg-ink",
        )}
        style={{
          width: 28,
          height: 26,
          transform: checked ? "translateX(28px)" : "translateX(0)",
        }}
      />
    </button>
  );
}
