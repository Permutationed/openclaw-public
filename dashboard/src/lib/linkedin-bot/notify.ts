import { promises as fs } from "node:fs";
import { join, dirname } from "node:path";
import { env } from "@/lib/env";
import { sendTelegram, loadTelegramToken } from "@/lib/channels/telegram";
import { withFileLock, atomicWriteJson, appendJsonlLine } from "@/lib/file-lock";

const NOTIFY_DIR = join(env.HOME, ".openclaw", "dashboard", "linkedin");
const NOTIFY_LOG = join(NOTIFY_DIR, "notifications.jsonl");
const NOTIFY_STATE = join(NOTIFY_DIR, "notify-state.json");

export type NotifyKind =
  | "login_required"
  | "login_timeout"
  | "login_succeeded"
  | "cooldown_weekly"
  | "cooldown_captcha"
  | "cooldown_checkpoint"
  | "cooldown_restricted"
  | "cooldown_burst"
  | "campaign_done"
  | "campaign_error"
  | "campaign_acceptance"
  | "campaign_reply"
  | "campaign_resolve"
  | "manual";

export interface NotifyInput {
  kind: NotifyKind;
  title: string;
  body: string;
  link?: string;
  /** When set, skip the per-kind debounce. */
  urgent?: boolean;
  /** Extra structured context for the audit log. */
  meta?: Record<string, unknown>;
}

export interface NotifyResult {
  ok: boolean;
  channel: "telegram" | "log_only" | "skipped_debounce";
  error?: string;
  audit: NotifyAudit;
}

export interface NotifyAudit {
  kind: NotifyKind;
  title: string;
  body: string;
  link?: string;
  ts: string;
  delivered: boolean;
  channel: string;
  error?: string;
  meta?: Record<string, unknown>;
}

interface NotifyState {
  lastSentByKind: Record<string, string>;
}

/** Per-kind debounce window so a recurring blocker (login_required, cooldowns) doesn't spam. */
const DEBOUNCE_MS: Record<NotifyKind, number> = {
  login_required: 60 * 60 * 1000, // 1h
  login_timeout: 30 * 60 * 1000,
  login_succeeded: 0, // always emit on the rare success event
  cooldown_weekly: 24 * 60 * 60 * 1000, // 1 per day
  cooldown_captcha: 6 * 60 * 60 * 1000,
  cooldown_checkpoint: 6 * 60 * 60 * 1000,
  cooldown_restricted: 24 * 60 * 60 * 1000,
  cooldown_burst: 60 * 60 * 1000,
  campaign_done: 0,
  campaign_error: 30 * 60 * 1000,
  campaign_acceptance: 12 * 60 * 60 * 1000,
  campaign_reply: 0,
  campaign_resolve: 0,
  manual: 0,
};

export async function notify(input: NotifyInput): Promise<NotifyResult> {
  await fs.mkdir(NOTIFY_DIR, { recursive: true });
  const ts = new Date().toISOString();

  // Hold the file lock only for read+reserve; release before the network call to avoid serializing concurrent notifies.
  const debounceMs = DEBOUNCE_MS[input.kind] ?? 0;
  type GateOutcome =
    | { type: "skip" }
    | { type: "send"; chatId: string | null; tokenPresent: boolean };

  // BUG-A-31 (low): resolve chatId / token OUTSIDE the file lock — the
  // previous design held NOTIFY_STATE while reading ~/.openclaw/openclaw.json
  // and the secrets keychain. Tens of ms per notify under lock; under burst
  // load + cooldown alerts it serialized. Move the IO outside; the gate
  // body just consults in-memory state + the pre-resolved values.
  const chatId = await resolveChatId();
  const tokenPresent = !!(await loadTelegramToken());

  const gate = await withFileLock(NOTIFY_STATE, async (): Promise<GateOutcome> => {
    const state = await loadState();
    const lastSent = state.lastSentByKind[input.kind];
    if (!input.urgent && debounceMs > 0 && lastSent) {
      const since = Date.now() - Date.parse(lastSent);
      if (Number.isFinite(since) && since >= 0 && since < debounceMs) {
        return { type: "skip" };
      }
    }
    // BUG-A-3 (medium): debounce slot is reserved AFTER confirmed delivery
    // (see below), not here — a transient Telegram failure no longer locks
    // out subsequent same-kind events for the entire DEBOUNCE_MS window.
    return { type: "send", chatId, tokenPresent };
  });

  if (gate.type === "skip") {
    const audit: NotifyAudit = {
      kind: input.kind,
      title: input.title,
      body: input.body,
      link: input.link,
      ts,
      delivered: false,
      channel: "skipped_debounce",
      meta: input.meta,
    };
    await appendAudit(audit);
    return { ok: true, channel: "skipped_debounce", audit };
  }

  const text = formatMessage(input);
  let delivered = false;
  let channel: NotifyResult["channel"] = "log_only";
  let error: string | undefined;

  if (gate.chatId) {
    if (gate.tokenPresent) {
      // Network call OUTSIDE the file lock — multiple notifies in flight
      // can run in parallel without serializing on a single mutex.
      const r = await sendTelegram({ chatId: gate.chatId, text, link: input.link });
      delivered = r.ok;
      channel = "telegram";
      if (!r.ok) error = r.error;
    } else {
      error = "telegram bot token not configured in ~/.openclaw/openclaw.json";
    }
  } else {
    error =
      "no chat_id configured — set OPENCLAW_NOTIFY_CHAT_ID env or notifications.chatId in ~/.openclaw/openclaw.json";
  }

  // BUG-A-3 (medium): reserve the debounce slot ONLY after a confirmed
  // successful delivery — flipped from the previous reserve-then-rollback
  // design so that a transient Telegram failure no longer locks subsequent
  // same-kind events out of the debounce window.
  if (delivered) {
    await withFileLock(NOTIFY_STATE, async () => {
      const state = await loadState();
      state.lastSentByKind[input.kind] = ts;
      await saveState(state);
    });
  }

  const audit: NotifyAudit = {
    kind: input.kind,
    title: input.title,
    body: input.body,
    link: input.link,
    ts,
    delivered,
    channel,
    error,
    meta: input.meta,
  };
  await appendAudit(audit);

  return { ok: delivered, channel, error, audit };
}

export async function readNotifyState(): Promise<{
  chatId: string | null;
  tokenConfigured: boolean;
  lastSentByKind: Record<string, string>;
  recent: NotifyAudit[];
}> {
  const chatId = await resolveChatId();
  const tokenConfigured = !!(await loadTelegramToken());
  const state = await loadState();
  const recent = await readRecentAudit(20);
  return { chatId, tokenConfigured, lastSentByKind: state.lastSentByKind, recent };
}

// Cap how much of the audit log we read into memory for the status API.
// 256 KiB is enough for ~1000 typical entries; older history stays on disk.
const STATUS_TAIL_BYTES = 256 * 1024;

async function readRecentAudit(limit: number): Promise<NotifyAudit[]> {
  let raw = "";
  try {
    const stat = await fs.stat(NOTIFY_LOG);
    if (stat.size <= STATUS_TAIL_BYTES) {
      raw = await fs.readFile(NOTIFY_LOG, "utf8");
    } else {
      // Tail-read the last STATUS_TAIL_BYTES so a long-lived sender does not
      // blow up the status endpoint (BUG #55).
      const fh = await fs.open(NOTIFY_LOG, "r");
      try {
        const buf = Buffer.alloc(STATUS_TAIL_BYTES);
        await fh.read(buf, 0, STATUS_TAIL_BYTES, stat.size - STATUS_TAIL_BYTES);
        raw = buf.toString("utf8");
        // Drop the (likely partial) first line.
        const nl = raw.indexOf("\n");
        if (nl >= 0) raw = raw.slice(nl + 1);
      } finally {
        await fh.close();
      }
    }
  } catch {
    return [];
  }
  const lines = raw.split(/\r?\n/).filter((l) => l.trim());
  const tail = lines.slice(-limit);
  return tail
    .map((l) => {
      try { return JSON.parse(l) as NotifyAudit; } catch { return null; }
    })
    .filter((x): x is NotifyAudit => x !== null);
}

async function loadState(): Promise<NotifyState> {
  try {
    const raw = await fs.readFile(NOTIFY_STATE, "utf8");
    const parsed = JSON.parse(raw) as Partial<NotifyState>;
    return { lastSentByKind: parsed.lastSentByKind ?? {} };
  } catch {
    return { lastSentByKind: {} };
  }
}

async function saveState(state: NotifyState): Promise<void> {
  await fs.mkdir(dirname(NOTIFY_STATE), { recursive: true });
  // Atomic write so a partial save can't corrupt the debounce gate.
  await atomicWriteJson(NOTIFY_STATE, state);
}

async function appendAudit(audit: NotifyAudit): Promise<void> {
  await appendJsonlLine(NOTIFY_LOG, audit);
}

interface OpenclawConfig {
  notifications?: { chatId?: string };
}

async function resolveChatId(): Promise<string | null> {
  const fromEnv = process.env.OPENCLAW_NOTIFY_CHAT_ID;
  if (fromEnv && fromEnv.trim()) return fromEnv.trim();
  try {
    const raw = await fs.readFile(join(env.OPENCLAW_DIR, "openclaw.json"), "utf8");
    const cfg = JSON.parse(raw) as OpenclawConfig;
    const chatId = cfg.notifications?.chatId;
    if (chatId && typeof chatId === "string" && chatId.trim()) return chatId.trim();
  } catch {
    /* file missing or malformed — fall through */
  }
  return null;
}

function formatMessage(input: NotifyInput): string {
  const head = `[OpenClaw • LinkedIn] ${input.title}`;
  return `${head}\n\n${input.body}`;
}
