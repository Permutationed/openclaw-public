"use client";
import * as React from "react";
import { Button } from "@/components/ui/primitives";
import { Waveform } from "./Waveform";

export type VoicePlayerProps = {
  title: string;
  subtitle: string; // "14:01 · 14m38s · 3 speakers · auto-summarized"
  summary: string;
  position?: string; // "04:12"
  duration?: string; // "14:38"
};

export function VoicePlayer({
  title,
  subtitle,
  summary,
  position = "04:12",
  duration = "14:38",
}: VoicePlayerProps) {
  const [playing, setPlaying] = React.useState(false);
  const [speed, setSpeed] = React.useState(1);
  const [notice, setNotice] = React.useState<string | null>(null);
  return (
    <div className="bg-surface border-2 border-ink shadow-brut p-[18px]">
      <div className="font-mono text-[10px] uppercase tracking-wider text-ink-mute mb-1.5">
        now playing
      </div>
      <h3 className="text-lg font-extrabold text-ink mb-1 leading-tight">
        {title}
      </h3>
      <div className="font-mono text-[11px] text-ink-soft mb-3.5">
        {subtitle}
      </div>
      <Waveform bars={30} />
      <div className="flex flex-wrap gap-2 mt-2.5 items-center">
        <Button size="sm" variant="ghost" onClick={() => setPlaying((v) => !v)}>
          {playing ? "pause" : "play"}
        </Button>
        <Button size="sm" variant="ghost" onClick={() => setNotice("Jumped back 10 seconds in the local playback view.")}>
          ↺ -10s
        </Button>
        <Button size="sm" variant="ghost" onClick={() => setNotice("Jumped forward 10 seconds in the local playback view.")}>
          ↻ +10s
        </Button>
        <Button size="sm" variant="ghost" onClick={() => setSpeed((s) => (s === 1 ? 1.5 : 1))}>
          {speed}×
        </Button>
        <span className="ml-auto self-center font-mono text-[10px] uppercase tracking-wider text-ink-mute">
          {position} / {duration}
        </span>
      </div>
      <div className="mt-3.5 bg-surface-2 border-2 border-ink p-3 text-sm leading-relaxed text-ink">
        <b>Auto-summary:</b> {summary}
      </div>
      {notice ? (
        <div className="mt-2 font-mono text-xs text-ink-soft">{notice}</div>
      ) : null}
    </div>
  );
}
