"use client";

import * as React from "react";
import {
  Bot,
  User as UserIcon,
  Wrench,
  MessageSquare,
  FileText,
  Send,
  Cog,
  Sparkles,
  Play,
} from "lucide-react";
import { cn } from "@/lib/utils";
import type { Actor, ActionType } from "@/lib/types";

function iconFor(actionType: ActionType, actor: Actor): React.ReactNode {
  if (actionType === "tool_call" || actionType === "tool_result") {
    return <Wrench className="h-3 w-3" />;
  }
  if (actionType === "channel_send") return <Send className="h-3 w-3" />;
  if (actionType === "file_write") return <FileText className="h-3 w-3" />;
  if (actionType === "decision") return <Sparkles className="h-3 w-3" />;
  if (actionType === "session_start") return <Play className="h-3 w-3" />;
  // default by actor for messages
  if (actor === "user") return <UserIcon className="h-3 w-3" />;
  if (actor === "agent" || actor === "claude-code" || actor === "codex")
    return <Bot className="h-3 w-3" />;
  if (actor === "cron" || actor === "system")
    return <Cog className="h-3 w-3" />;
  return <MessageSquare className="h-3 w-3" />;
}

function colorFor(actor: Actor): string {
  switch (actor) {
    case "user":
      return "bg-emerald-500/10 text-emerald-300 border-emerald-500/20";
    case "agent":
    case "claude-code":
      return "bg-violet-500/10 text-violet-300 border-violet-500/20";
    case "codex":
      return "bg-sky-500/10 text-sky-300 border-sky-500/20";
    case "cron":
      return "bg-yellow-500/10 text-yellow-300 border-yellow-500/20";
    case "system":
      return "bg-zinc-700/30 text-zinc-300 border-zinc-700";
    default:
      return "bg-zinc-800 text-zinc-300 border-zinc-700";
  }
}

export interface EventPillProps {
  actionType: ActionType;
  actor: Actor;
  className?: string;
  label?: string;
}

export function EventPill({
  actionType,
  actor,
  className,
  label,
}: EventPillProps) {
  return (
    <span
      className={cn(
        "inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[10px] font-medium",
        colorFor(actor),
        className,
      )}
    >
      {iconFor(actionType, actor)}
      <span>{label ?? `${actor}:${actionType}`}</span>
    </span>
  );
}
