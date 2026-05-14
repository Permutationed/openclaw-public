"use client";
import * as React from "react";
import { ChatPanel } from "@/components/ChatPanel";
import { cn } from "@/lib/utils";

const ENGINES = ["conductor", "codex", "claude", "qwen"] as const;
type Engine = (typeof ENGINES)[number];

// Engine chips abstract over the underlying chat brain. claude / conductor /
// codex all currently route through Bedrock (Sonnet) — Phase 2 will add
// explicit native codex / conductor routing. qwen routes to the OSS Qwen.
const ENGINE_TO_BRAIN: Record<Engine, "bedrock" | "qwen"> = {
  conductor: "bedrock",
  codex: "bedrock",
  claude: "bedrock",
  qwen: "qwen",
};

export function CommandBar() {
  const [engine, setEngine] = React.useState<Engine>("claude");
  const brain = ENGINE_TO_BRAIN[engine];

  return (
    <div className="border-2 border-ink bg-surface shadow-brut flex flex-col">
      <div className="border-b-2 border-ink px-4 py-3 flex items-center justify-between bg-surface-2">
        <span className="font-mono text-[11px] font-bold uppercase tracking-[0.12em]">
          command bar
        </span>
        <span className="font-mono text-[11px] uppercase tracking-[0.12em] text-ink-soft">
          ⌘k · plan, then run
        </span>
      </div>
      <div className="flex-1 min-h-[260px]">
        <ChatPanel brain={brain} />
      </div>
      <div className="border-t-2 border-ink px-4 py-2 flex items-center gap-2 bg-surface-2 flex-wrap">
        {ENGINES.map((e) => (
          <button
            key={e}
            type="button"
            data-testid="engine-chip"
            data-active={engine === e}
            onClick={() => setEngine(e)}
            title={
              e === "conductor" || e === "codex"
                ? `${e} chip routes through Claude Sonnet today; native ${e} routing is Phase 2`
                : undefined
            }
            className={cn(
              "font-mono text-[10px] font-bold uppercase tracking-[0.08em] border-2 border-ink px-2 py-0.5",
              engine === e ? "bg-ink text-surface" : "bg-surface text-ink",
            )}
          >
            {e}
          </button>
        ))}
        <span className="ml-auto font-mono text-[10px] text-ink-mute">
          brain: {brain}
        </span>
      </div>
    </div>
  );
}
