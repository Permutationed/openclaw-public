import * as React from "react";
import { cn } from "@/lib/utils";

export type SettingRowProps = {
  skey: React.ReactNode;
  sdesc?: React.ReactNode;
  children?: React.ReactNode;
  /** Render the row without a top border — use for the first row in a group. */
  first?: boolean;
  monoDesc?: boolean;
  className?: string;
};

/**
 * Brutalist setting row — `[label/desc] [control]` grid. First row gets no top
 * border; subsequent rows have a hairline border-soft separator.
 */
export function SettingRow({
  skey,
  sdesc,
  children,
  first,
  monoDesc,
  className,
}: SettingRowProps) {
  return (
    <div
      data-setting-row
      className={cn(
        "grid grid-cols-[1fr_auto] gap-4.5 py-3 items-center density-pad-row",
        !first && "border-t border-border-soft",
        className,
      )}
    >
      <div className="min-w-0">
        <div className="text-sm font-semibold text-ink">{skey}</div>
        {sdesc ? (
          <div
            className={cn(
              "text-xs text-ink-soft mt-0.5 break-words",
              monoDesc && "font-mono",
            )}
          >
            {sdesc}
          </div>
        ) : null}
      </div>
      {children ? <div className="flex items-center gap-2">{children}</div> : null}
    </div>
  );
}
