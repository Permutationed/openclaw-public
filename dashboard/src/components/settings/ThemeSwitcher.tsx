"use client";
import * as React from "react";
import { useTheme } from "@/lib/theme";
import { cn } from "@/lib/utils";

const THEMES = [
  {
    id: "b" as const,
    name: "B · Industrial",
    desc: "Inter Tight · cream + ink · rust accent · 2px borders · 4px shadows.",
    swatches: ["#f4f1ea", "#0a0a0a", "#c0532f", "#1d7a3f"],
    previewLabel: "BORDER / INK / ACCENT",
    labelMono: false,
  },
  {
    id: "c" as const,
    name: "C · Hybrid",
    desc: "Inter Tight headings + JetBrains Mono labels · warm white · teal accent · 3px shadows.",
    swatches: ["#f5f5f0", "#0a0a0a", "#2d5f5d", "#f3c441"],
    previewLabel: "// border / ink / accent",
    labelMono: true,
  },
];

export function ThemeSwitcher() {
  const { theme, setTheme } = useTheme();
  const [mounted, setMounted] = React.useState(false);

  React.useEffect(() => {
    setMounted(true);
  }, []);

  return (
    <div className="grid grid-cols-1 md:grid-cols-2 gap-3.5 mt-3.5">
      {THEMES.map((t) => {
        const active = mounted && theme === t.id;
        return (
          <button
            key={t.id}
            type="button"
            data-pick={t.id}
            onClick={() => setTheme(t.id)}
            aria-pressed={active}
            className={cn(
              "p-4.5 border-2 border-ink bg-surface text-left brut-press shadow-brut-sm",
              active && "shadow-brut-acc border-accent",
            )}
          >
            <div className="flex gap-1 mb-2">
              {t.swatches.map((c, i) => (
                <span
                  key={i}
                  className="border border-ink"
                  style={{ background: c, width: 22, height: 22 }}
                />
              ))}
            </div>
            <h4 className="text-base font-extrabold mb-1">{t.name}</h4>
            <p className="text-xs text-ink-soft mb-3">{t.desc}</p>
            <div className="bg-surface-2 border border-ink p-2 min-w-0">
              <div className="text-base sm:text-lg font-extrabold tracking-tight break-words">
                Operator Console.
              </div>
              <div
                className={cn(
                  "text-[11px] text-ink-mute mt-1 uppercase tracking-[0.08em]",
                  t.labelMono ? "font-mono" : "font-bold",
                )}
              >
                {t.previewLabel}
              </div>
              <div className="font-mono text-sm font-bold break-words">2px / ink / accent</div>
            </div>
          </button>
        );
      })}
    </div>
  );
}
