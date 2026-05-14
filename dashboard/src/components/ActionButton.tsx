"use client";
import * as React from "react";
import { cn } from "@/lib/utils";

type Accent = "emerald" | "violet" | "orange" | "sky";

interface ActionButtonProps {
  icon: React.ReactNode;
  label: string;
  description: string;
  onClick?: () => void;
  disabled?: boolean;
  accent?: Accent;
}

const accentMap: Record<
  Accent,
  { ring: string; glow: string; text: string; iconBg: string }
> = {
  emerald: {
    ring: "hover:border-emerald-500/40",
    glow: "hover:shadow-emerald-500/20",
    text: "text-emerald-400",
    iconBg: "bg-emerald-500/10 group-hover:bg-emerald-500/20",
  },
  violet: {
    ring: "hover:border-violet-500/40",
    glow: "hover:shadow-violet-500/20",
    text: "text-violet-400",
    iconBg: "bg-violet-500/10 group-hover:bg-violet-500/20",
  },
  orange: {
    ring: "hover:border-orange-500/40",
    glow: "hover:shadow-orange-500/20",
    text: "text-orange-400",
    iconBg: "bg-orange-500/10 group-hover:bg-orange-500/20",
  },
  sky: {
    ring: "hover:border-sky-500/40",
    glow: "hover:shadow-sky-500/20",
    text: "text-sky-400",
    iconBg: "bg-sky-500/10 group-hover:bg-sky-500/20",
  },
};

export function ActionButton({
  icon,
  label,
  description,
  onClick,
  disabled,
  accent = "emerald",
}: ActionButtonProps) {
  const a = accentMap[accent];
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      className={cn(
        "group relative flex w-full items-start gap-4 rounded-xl border border-zinc-800 bg-zinc-950/50 p-5 text-left transition-all",
        "shadow-lg backdrop-blur-sm",
        "hover:-translate-y-0.5 hover:bg-zinc-900/70",
        a.ring,
        a.glow,
        "disabled:cursor-not-allowed disabled:opacity-50 disabled:hover:translate-y-0",
      )}
    >
      <div
        className={cn(
          "flex h-10 w-10 shrink-0 items-center justify-center rounded-lg transition-colors",
          a.iconBg,
          a.text,
        )}
      >
        {icon}
      </div>
      <div className="min-w-0 flex-1">
        <div className={cn("text-sm font-semibold", a.text)}>{label}</div>
        <div className="mt-1 truncate text-xs text-zinc-400">{description}</div>
      </div>
    </button>
  );
}
