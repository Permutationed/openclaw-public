import type { KpiTrend } from "@/components/ui/KpiCard";

export type KpiMode = {
  /** Short uppercase chip text shown in the card (e.g., "24H", "TO REPLY"). */
  mode: string;
  /** Lowercase label below the mode chip (e.g., "api cost"). */
  label: string;
  /** Big number / formatted value (e.g., "$3.42", "+1,247"). */
  value: string;
  /** Caption row beneath the value. Empty string hides the row. */
  delta: string;
  /** Trend color for the delta row. */
  trend: KpiTrend;
};

export type ClickableKpi = {
  /** Stable id used for keying and cycle-state persistence (e.g., "api-cost"). */
  id: string;
  /** Optional destination for dashboard KPI cards that should navigate. */
  href?: string;
  /** Ordered modes the card cycles through on click. Length 1–4. */
  modes: KpiMode[];
};
