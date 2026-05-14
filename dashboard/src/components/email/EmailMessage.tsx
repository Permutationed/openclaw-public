"use client";
import * as React from "react";
import { Pill } from "@/components/ui/Pill";
import { cn } from "@/lib/utils";

export type EmailMessageData = {
  id: string;
  from: string;
  meta: string;
  body: React.ReactNode;
  variant?: "inbound" | "outbound";
  badge?: string;
  aiSuggestion?: string;
};

export type EmailMessageProps = {
  message: EmailMessageData;
};

export function EmailMessage({ message }: EmailMessageProps) {
  const outbound = message.variant === "outbound";
  return (
    <div
      className={cn(
        "border-2 border-ink shadow-brut-sm p-3.5 px-4.5 mb-3",
        outbound ? "bg-surface-2 border-dashed" : "bg-surface",
      )}
    >
      <div className="flex justify-between items-center pb-2 border-b border-border-soft mb-2 font-mono text-[11px] text-ink-soft gap-3">
        <span className="truncate">
          <b className="text-ink">{message.from}</b> · {message.meta}
        </span>
        {message.badge ? (
          <Pill variant={outbound ? "accent" : "default"}>{message.badge}</Pill>
        ) : null}
      </div>
      {message.aiSuggestion ? (
        <div className="bg-accent text-accent-fg px-3 py-2 font-mono text-[11px] mb-2.5">
          {message.aiSuggestion}
        </div>
      ) : null}
      <div className="text-sm leading-relaxed text-ink whitespace-pre-line">
        {message.body}
      </div>
    </div>
  );
}
