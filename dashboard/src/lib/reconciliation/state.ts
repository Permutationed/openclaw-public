import { readFile, writeFile, rename, mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { env } from "@/lib/env";

export interface ReconciliationState {
  enabled: boolean;
  lastCycleAt: string | null;
  cyclesToday: number;
  cyclesTodayResetDate: string;
  autoCorrectsToday: number;
  hyperQuestionsAnsweredToday: number;
  lastError?: string;
}

export function defaultStatePath(): string {
  return process.env.RECONCILIATION_STATE_PATH
    ?? join(/* turbopackIgnore: true */ env.HOME, ".openclaw", "dashboard", "reconciliation", "state.json");
}

export function todayYMD(): string {
  return new Date().toISOString().slice(0, 10);
}

function defaultState(): ReconciliationState {
  return {
    enabled: true,
    lastCycleAt: null,
    cyclesToday: 0,
    cyclesTodayResetDate: todayYMD(),
    autoCorrectsToday: 0,
    hyperQuestionsAnsweredToday: 0,
  };
}

export async function readState(filePath?: string): Promise<ReconciliationState> {
  const file = filePath ?? defaultStatePath();
  try {
    const raw = await readFile(/* turbopackIgnore: true */ file, "utf-8");
    const parsed = JSON.parse(raw) as Partial<ReconciliationState>;
    return { ...defaultState(), ...parsed };
  } catch {
    return defaultState();
  }
}

export async function writeState(state: ReconciliationState, filePath?: string): Promise<void> {
  const file = filePath ?? defaultStatePath();
  const tmp = `${file}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  await mkdir(dirname(/* turbopackIgnore: true */ file), { recursive: true });
  await writeFile(/* turbopackIgnore: true */ tmp, JSON.stringify(state, null, 2), "utf-8");
  await rename(/* turbopackIgnore: true */ tmp, file);
}
