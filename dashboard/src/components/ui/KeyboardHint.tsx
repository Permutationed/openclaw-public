import * as React from "react";
import { cn } from "@/lib/utils";

export type KeyboardHintProps = {
  children: React.ReactNode;
  className?: string;
};

export function KeyboardHint({ children, className }: KeyboardHintProps) {
  return (
    <span className={cn("font-mono text-xs text-ink-mute", className)}>
      {children}
    </span>
  );
}
