"use client";
import * as React from "react";
import { cva, type VariantProps } from "class-variance-authority";
import { cn } from "@/lib/utils";

const pillVariants = cva(
  "inline-flex items-center gap-1 border-2 border-ink px-2 py-0.5 font-mono text-[10px] font-bold uppercase tracking-wider leading-none",
  {
    variants: {
      variant: {
        default: "bg-surface text-ink",
        ok: "bg-ok text-white",
        warn: "bg-warn text-ink",
        err: "bg-err text-white",
        info: "bg-info text-white",
        accent: "bg-accent text-accent-fg",
      },
    },
    defaultVariants: {
      variant: "default",
    },
  },
);

export type PillProps = React.HTMLAttributes<HTMLSpanElement> &
  VariantProps<typeof pillVariants>;

export function Pill({ className, variant, ...props }: PillProps) {
  return (
    <span
      className={cn(pillVariants({ variant }), className)}
      {...props}
    />
  );
}
