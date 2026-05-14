import * as React from "react";
import { cn } from "@/lib/utils";

export type PageHeaderProps = {
  eyebrow?: string;
  title: string;
  subtitle?: React.ReactNode;
  className?: string;
};

export function PageHeader({
  eyebrow,
  title,
  subtitle,
  className,
}: PageHeaderProps) {
  return (
    <div data-page-header className={cn("mb-6", className)}>
      {eyebrow ? (
        <span className="inline-block px-2.5 py-1 bg-accent text-accent-fg font-mono text-xs font-bold uppercase tracking-wider mb-3">
          {eyebrow}
        </span>
      ) : null}
      <h1
        data-page-title
        className="text-5xl font-extrabold tracking-tight leading-none mb-2 text-ink"
      >
        {title}
      </h1>
      {subtitle ? (
        <p className="text-base text-ink-soft max-w-2xl">{subtitle}</p>
      ) : null}
    </div>
  );
}
