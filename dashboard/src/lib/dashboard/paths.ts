import { join } from "node:path";
import { homedir } from "node:os";

/** ~/Documents/openclaw-runs/email-outbox by default; RUNS_DIR overrides. */
export function emailOutboxDir(): string {
  return join(
    process.env.RUNS_DIR ?? join(homedir(), "Documents", "openclaw-runs"),
    "email-outbox",
  );
}

/** ~/Documents/openclaw-runs/campaigns by default; RUNS_DIR overrides. */
export function campaignsDir(): string {
  return join(
    process.env.RUNS_DIR ?? join(homedir(), "Documents", "openclaw-runs"),
    "campaigns",
  );
}
