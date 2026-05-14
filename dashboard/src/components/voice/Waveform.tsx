
export type WaveformProps = {
  bars?: number;
  /** Optional explicit heights (0–100). If omitted, a deterministic seed pattern is used. */
  heights?: number[];
};

// Deterministic fallback pattern so SSR/CSR match and the bars don't dance on
// every render when no waveform data is available yet.
const DEFAULT_HEIGHTS = [
  30, 50, 80, 60, 40, 90, 75, 55, 40, 30, 65, 80, 90, 70, 50, 60, 80, 95, 60,
  30, 50, 70, 80, 55, 35, 50, 75, 90, 65, 40,
];

export function Waveform({ bars = 30, heights }: WaveformProps) {
  const data = heights ?? DEFAULT_HEIGHTS;
  const items = Array.from({ length: bars }, (_, i) => data[i % data.length]);
  return (
    <div className="h-14 bg-surface-2 border-2 border-ink flex items-end gap-0.5 p-1.5">
      {items.map((h, i) => (
        <span
          key={i}
          className="bg-accent inline-block w-1"
          style={{ height: `${h}%` }}
        />
      ))}
    </div>
  );
}
