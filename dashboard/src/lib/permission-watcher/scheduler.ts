import { detectOnce, type DetectedDialog, type DetectorDeps } from "./detector";

export interface WatcherEntry {
  callId: string;
  toolName: string;
  startedAt: number;
  /** When activated (after grace), the timestamp the poller began. null while in grace. */
  activatedAt: number | null;
  /** A hard back-stop — clears the entry after this timestamp regardless. */
  expiresAt: number;
  /**
   * [BUG_AUDIT #079] AbortSignal for this watch. stopWatching() calls
   * abort() so in-flight askUser() Promises reject immediately and
   * tickInFlight resets, allowing new watches to process dialogs.
   */
  signal: AbortSignal;
}

export interface SchedulerOpts {
  graceMs?: number;
  tickMs?: number;
  maxPollMs?: number;
  detector?: DetectorDeps;
  onDialog: (entry: WatcherEntry, dialog: DetectedDialog) => Promise<void>;
  now?: () => number;
}

const DEFAULT_GRACE_MS = 10_000;
const DEFAULT_TICK_MS = 5_000;
const DEFAULT_MAX_POLL_MS = 60_000;

/** Event-driven scheduler: hold for graceMs, then poll every tickMs until stop or maxPollMs. */
export class PermissionScheduler {
  private entries = new Map<string, WatcherEntry>();
  /** [BUG_AUDIT #079] Per-entry AbortControllers so stopWatching can abort in-flight asks. */
  private controllers = new Map<string, AbortController>();
  private timer: NodeJS.Timeout | null = null;
  private readonly graceMs: number;
  private readonly tickMs: number;
  private readonly maxPollMs: number;
  private readonly detector: DetectorDeps;
  private readonly onDialog: SchedulerOpts["onDialog"];
  private readonly now: () => number;
  // tick() can await up to 5min (Telegram poll); without this guard, setInterval would accumulate ~60 in-flight ticks per ask.
  private tickInFlight = false;

  constructor(opts: SchedulerOpts) {
    this.graceMs = opts.graceMs ?? DEFAULT_GRACE_MS;
    this.tickMs = opts.tickMs ?? DEFAULT_TICK_MS;
    this.maxPollMs = opts.maxPollMs ?? DEFAULT_MAX_POLL_MS;
    this.detector = opts.detector ?? {};
    this.onDialog = opts.onDialog;
    this.now = opts.now ?? (() => Date.now());
  }

  startWatching(callId: string, toolName: string): void {
    const t = this.now();
    // [BUG_AUDIT #079] Create a fresh AbortController for this watch.
    const controller = new AbortController();
    this.controllers.set(callId, controller);
    this.entries.set(callId, {
      callId,
      toolName,
      startedAt: t,
      activatedAt: null,
      expiresAt: t + this.graceMs + this.maxPollMs,
      signal: controller.signal,
    });
    this.ensureTicker();
  }

  stopWatching(callId: string): void {
    // [BUG_AUDIT #079] Abort any in-flight ask so tickInFlight resets promptly.
    const controller = this.controllers.get(callId);
    if (controller) {
      controller.abort();
      this.controllers.delete(callId);
    }
    this.entries.delete(callId);
    if (this.entries.size === 0) this.stopTicker();
  }

  /** Test/manual entry point — runs one tick synchronously. */
  async runOnce(): Promise<void> {
    await this.tick();
  }

  size(): number {
    return this.entries.size;
  }

  /** BUG-A5-10: callers (handleDialog) need to revalidate that the watch
   * entry is still alive after a long await before clicking Allow. */
  isWatching(callId: string): boolean {
    return this.entries.has(callId);
  }

  private ensureTicker(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.tick();
    }, this.tickMs);
    // Don't keep the node process alive just because we're watching.
    if (typeof (this.timer as unknown as { unref?: () => void }).unref === "function") {
      (this.timer as unknown as { unref: () => void }).unref();
    }
  }

  private stopTicker(): void {
    if (!this.timer) return;
    clearInterval(this.timer);
    this.timer = null;
  }

  private async tick(): Promise<void> {
    if (this.tickInFlight) return;
    this.tickInFlight = true;
    try {
      await this.tickInner();
    } finally {
      this.tickInFlight = false;
    }
  }

  private async tickInner(): Promise<void> {
    if (this.entries.size === 0) {
      this.stopTicker();
      return;
    }
    const t = this.now();
    let anyActive = false;
    for (const e of this.entries.values()) {
      if (t >= e.expiresAt) {
        this.entries.delete(e.callId);
        continue;
      }
      if (e.activatedAt === null) {
        if (t - e.startedAt >= this.graceMs) {
          e.activatedAt = t;
        } else {
          continue;
        }
      }
      anyActive = true;
    }
    if (!anyActive) return;
    const dialog = await detectOnce(this.detector);
    if (!dialog) return;
    // Deliver the dialog to EVERY active entry rather than just the first
    // one. Previously the first entry "won" regardless of which
    // tool actually triggered the dialog — if you had two long-running
    // tools and the second one hit the permission prompt, the user got
    // asked about the first call's id. With multi-delivery the user can
    // disambiguate via the callId in the message; the dedup happens at the
    // audit layer (entries that already have a sent ask for this dialog
    // key are skipped by `markSeen` on the entry side).
    // D-116: Deliver dialogs to all active entries IN PARALLEL. With the
    // previous sequential await, a long-pending askUser (5min Telegram
    // approval) would stall every other entry's delivery, compounding into
    // a 10+ minute delay for two simultaneous prompts. Run in parallel so
    // each entry's askUser proceeds independently; collect errors after.
    const active = [...this.entries.values()].filter((e) => e.activatedAt !== null);
    const results = await Promise.allSettled(
      active.map((e) => this.onDialog(e, dialog)),
    );
    for (const r of results) {
      if (r.status === "rejected") {
        console.warn(
          "[permission-watcher] onDialog failed:",
          (r.reason as Error).message,
        );
      }
    }
  }
}
