"use client";
import * as React from "react";
import { Pill } from "@/components/ui/Pill";
import { Button } from "@/components/ui/primitives";
import { HuddleList } from "./HuddleList";
import type { HuddleData } from "./HuddleCard";
import { VoicePlayer } from "./VoicePlayer";
import { RoutingRules, type RoutingRule } from "./RoutingRules";

export type HuddlePlayback = {
  id: string;
  title: string;
  subtitle: string;
  summary: string;
  position: string;
  duration: string;
};

export type VoiceClientProps = {
  huddles: HuddleData[];
  /** Per-id playback metadata. Falls back to a synthesized record if missing. */
  playback: Record<string, HuddlePlayback>;
  rules?: RoutingRule[];
  defaultId?: string;
  todayCount?: number;
  status?: { connected: boolean; bridge: string };
};

function fallbackPlayback(h: HuddleData): HuddlePlayback {
  return {
    id: h.id,
    title: h.title,
    subtitle: `${h.time} · ${h.duration} · ${h.speakers.length} speakers · auto-summarized`,
    summary: "No transcript summary is available for this local recording.",
    position: "00:00",
    duration: h.duration,
  };
}

export function VoiceClient({
  huddles,
  playback,
  rules,
  defaultId,
  todayCount,
  status,
}: VoiceClientProps) {
  const initial = defaultId ?? huddles[0]?.id ?? null;
  const [selectedId, setSelectedId] = React.useState<string | null>(initial);
  const connected = status?.connected ?? false;
  const bridge = status?.bridge ?? "no voice bridge configured";

  const current: HuddlePlayback | null = React.useMemo(() => {
    if (!selectedId) return null;
    const meta = playback[selectedId];
    if (meta) return meta;
    const h = huddles.find((x) => x.id === selectedId);
    return h ? fallbackPlayback(h) : null;
  }, [selectedId, playback, huddles]);

  return (
    <div className="bg-surface min-h-full">
      <div className="flex items-center justify-between border-b-2 border-ink bg-surface-2 px-7 py-3.5">
        <div className="text-sm text-ink-soft">
          workspace / <span className="text-ink font-bold">Voice</span>
        </div>
        <div className="flex items-center gap-2">
          <Pill variant={connected ? "ok" : "err"}>
            willow {connected ? "connected" : "offline"} · {bridge}
          </Pill>
          <Button
            variant="primary"
            size="sm"
            disabled
            title="Huddle start is not yet wired to a backend route. Use the Willow bridge directly for now."
          >
            + Start huddle
          </Button>
        </div>
      </div>
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4 px-7 pb-7 pt-4">
        <HuddleList
          huddles={huddles}
          selectedId={selectedId}
          onSelect={setSelectedId}
          todayCount={todayCount}
        />
        <div className="flex flex-col gap-3.5">
          {current ? (
            <VoicePlayer
              title={current.title}
              subtitle={current.subtitle}
              summary={current.summary}
              position={current.position}
              duration={current.duration}
            />
          ) : (
            <div className="bg-surface border-2 border-ink shadow-brut p-[18px] font-mono text-xs text-ink-mute">
              Select a huddle to play.
            </div>
          )}
          <RoutingRules rules={rules} />
        </div>
      </div>
    </div>
  );
}
