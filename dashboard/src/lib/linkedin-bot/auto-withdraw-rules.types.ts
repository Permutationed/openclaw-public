/**
 * Pure types + constants for the LinkedIn auto-withdraw rules. No server-side
 * imports — safe for client components to import without dragging fs / file-lock
 * (and transitively node:child_process) into the client bundle.
 *
 * The server-side runtime (validateRules, readRules, writeRules) lives in
 * `./auto-withdraw-rules.ts` and re-exports these types so existing callers
 * keep working.
 */

export type SweepFrequencyHours = 6 | 12 | 24;

export interface AutoWithdrawRules {
  enabled: boolean;
  pendingDaysThreshold: number;
  requireNoProfileActivityDays: number;
  requireNoProfileViewedYou: boolean;
  sweepFrequencyHours: SweepFrequencyHours;
  updatedAt: string;
}

export const DEFAULT_RULES: AutoWithdrawRules = {
  enabled: false,
  pendingDaysThreshold: 21,
  requireNoProfileActivityDays: 14,
  requireNoProfileViewedYou: false,
  sweepFrequencyHours: 6,
  updatedAt: "1970-01-01T00:00:00.000Z",
};

export interface ValidationError {
  field: keyof AutoWithdrawRules;
  message: string;
}
