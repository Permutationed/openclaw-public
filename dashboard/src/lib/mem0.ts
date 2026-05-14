import type { Actor, ActionType, KGGraph, KGNode, KGEdge, SessionEvent } from "@/lib/types";
import { getAudit } from "@/lib/audit-log";
import {
  spawnGbrain,
  spawnGbrainOrThrow,
  parseSearchHits,
  parseStats,
  type GbrainHit,
  type GbrainStats,
} from "@/lib/gbrain";

async function gbrainQuery(query: string, limit: number): Promise<GbrainHit[]> {
  const r = await spawnGbrain([
    "query",
    query,
    "--limit",
    String(limit),
    "--json",
  ]);
  if (r.code !== 0) return [];
  // gbrain --json returns { hits: [{score, slug, snippet}] }; previously
  // we were running parseSearchHits (which expects "[score] slug -- snippet"
  // text rows) and silently getting [] back. Parse JSON to match the flag.
  try {
    const parsed = JSON.parse(r.stdout) as unknown;
    if (parsed && typeof parsed === "object" && Array.isArray((parsed as { hits?: unknown[] }).hits)) {
      const hits = (parsed as { hits: unknown[] }).hits;
      return hits
        .filter((h): h is { score?: number; slug?: string; snippet?: string } =>
          typeof h === "object" && h !== null,
        )
        .map((h) => ({
          score: typeof h.score === "number" ? h.score : 0,
          slug: typeof h.slug === "string" ? h.slug : "",
          snippet: typeof h.snippet === "string" ? h.snippet : "",
        }))
        .filter((h) => h.slug !== "");
    }
  } catch {
    // Fall through to text parser for older gbrain versions.
  }
  return parseSearchHits(r.stdout);
}

/**
 * Single-slot serializer for `gbrain put` calls originating from this
 * module. The previous `gbrainPut` here bypassed gbrain.ts's `gbrainPutQueue`
 * — capture-API bursts ended up spawning N parallel gbrain children, each
 * blocking on `withGbrainLock` inside spawnGbrain but holding memory until
 * their turn. Use the same single-slot pattern as gbrain.ts so capture-burst
 * RAM stays flat.
 */
let mem0PutQueue: Promise<unknown> = Promise.resolve();

async function gbrainPut(
  slug: string,
  page: string,
  opts: { noEmbed?: boolean } = {},
): Promise<void> {
  // mem0.ts pre-renders the page (frontmatter + body) so we pass the full
  // content via stdin to the put command instead of going through
  // gbrain.ts's composeMarkdownPage helper.
  const args = ["put", slug, "--content", page];
  if (opts.noEmbed) args.push("--no-embed");
  // BUG_AUDIT #040 (P1): use the throwing variant so KGStore.add()
  // surfaces gbrain failures instead of silently reporting success.
  const next = mem0PutQueue.then(
    () => spawnGbrainOrThrow(args),
    () => spawnGbrainOrThrow(args),
  );
  // Keep the chain alive on rejections so a single failure doesn't
  // permanently dead-end the queue.
  mem0PutQueue = next.catch(() => undefined);
  await next;
}

async function gbrainStats(): Promise<GbrainStats | null> {
  // BUG_AUDIT #041 (P1): we asked for `--json` but parsed via the text
  // line parser, so `pages`/`chunks`/etc. were always 0. Drop `--json`
  // and use the canonical text parser the rest of the dashboard already
  // relies on. (If we want JSON output later, parse JSON here AND in any
  // other call site that uses `parseStats`.)
  const r = await spawnGbrain(["stats"]);
  if (r.code !== 0) return null;
  try {
    return parseStats(r.stdout);
  } catch {
    return null;
  }
}

interface GbrainGraphSub {
  nodes: Array<{ slug: string; title?: string }>;
  edges: Array<{ from: string; to: string; type: string }>;
}

async function gbrainGraphQuery(
  _slug: string,
  _opts: { depth?: number; direction?: "in" | "out" | "both" } = {},
): Promise<GbrainGraphSub> {
  // TODO: wire to `gbrain graph <slug>` once the new gbrain CLI exposes a
  // typed-link query. For now the audit-synthesized graph is the only source.
  return { nodes: [], edges: [] };
}

async function gbrainList(
  _opts: { type?: string; limit?: number } = {},
): Promise<string[]> {
  // TODO: wire to `gbrain list --type <type>` once that subcommand exists.
  return [];
}

interface AddMetadata {
  sessionId: string;
  actor: Actor;
  actionType: ActionType;
  timestamp: string;
  eventId: string;
  [k: string]: unknown;
}

export interface KGSearchResult {
  id: string;
  text: string;
  score: number;
  metadata: Record<string, unknown>;
}

interface GraphOpts {
  since?: string;
  actor?: Actor;
  limit?: number;
}

const HIGH_SIGNAL_TYPES: ReadonlySet<ActionType> = new Set<ActionType>([
  "tool_call",
  "tool_result",
  "decision",
  "file_write",
  "channel_send",
  "message",
]);

const NOISE_PATTERNS: readonly RegExp[] = [
  /^\[OpenClaw heartbeat poll\]$/i,
  /^\s*ok\s*$/i,
  /^\s*\.{3,}\s*$/,
  /^\s*\(no content\)\s*$/i,
];

function isNoise(text: string): boolean {
  const t = text.trim();
  if (t.length < 12) return true;
  return NOISE_PATTERNS.some((re) => re.test(t));
}

type GbrainPutFn = (slug: string, page: string, opts?: { noEmbed?: boolean }) => Promise<void>;

interface KGStoreOpts {
  /** Injectable gbrainPut for tests — avoids mock.module bleed. */
  _gbrainPut?: GbrainPutFn;
}

/**
 * KG store backed by gbrain (Postgres+pgvector via PGLite). The audit-log
 * sqlite mirror remains the durable source-of-truth for raw events; gbrain is
 * the intelligent / queryable layer on top.
 */
export class KGStore {
  private readonly _put: GbrainPutFn;

  constructor(opts?: KGStoreOpts) {
    this._put = opts?._gbrainPut ?? gbrainPut;
  }

  /**
   * Push a session event into gbrain as one brain page per event. Page slug
   * is `events/<sessionShort>/<eventId>` so events stay grouped under their
   * session and gbrain's auto-link extraction can wire entities together.
   * Audit-log mirror is written separately by jsonl-watcher.
   *
   * BUG_AUDIT #037: gbrain failures are now re-thrown so callers' .catch
   * retry logic can run. Previously the catch block only logged and resolved.
   */
  async add(text: string, metadata: AddMetadata): Promise<void> {
    const trimmed = text.trim();
    if (!trimmed) return;
    if (!HIGH_SIGNAL_TYPES.has(metadata.actionType)) return;
    if (isNoise(trimmed)) return;

    const slug = pageSlug(metadata.sessionId, metadata.eventId);
    const page = renderPage(text, metadata);
    // --no-embed keeps ingest fast (~50ms vs ~2-3s with embed). The
    // boot.ts background sweep runs `gbrain embed --stale` on a timer to
    // catch up.
    // BUG_AUDIT #037: do NOT catch here. Let errors propagate so callers'
    // .catch retry logic (e.g. the jsonl-watcher's retry loop) can act.
    await this._put(slug, page, { noEmbed: true });
  }

  /**
   * Hybrid semantic+keyword search via gbrain. If gbrain returns nothing
   * (e.g. brain is still empty), fall back to the audit-log FTS5 mirror so
   * the dashboard search bar always has *something* to show.
   */
  async search(query: string, limit = 20): Promise<KGSearchResult[]> {
    try {
      const hits = await gbrainQuery(query, limit);
      if (hits.length > 0) {
        return hits.map((h) => ({
          id: h.slug,
          text: h.snippet,
          score: h.score,
          metadata: { source: "gbrain", slug: h.slug },
        }));
      }
    } catch (err) {
      console.warn("[gbrain] search failed, falling back to audit:", (err as Error).message);
    }
    try {
      const events = getAudit().search(query, limit);
      return events.map((e, i) => ({
        id: e.id,
        text: e.text,
        score: 1 - i / Math.max(events.length, 1),
        metadata: {
          source: "audit",
          actor: e.actor,
          actionType: e.actionType,
          sessionId: e.sessionId,
          timestamp: e.timestamp,
        },
      }));
    } catch (err) {
      console.warn("[gbrain] audit fallback failed:", (err as Error).message);
      return [];
    }
  }

  async episodeCount(): Promise<number> {
    try {
      const stats = await gbrainStats();
      if (stats) return stats.pages;
    } catch {
      /* fall through to audit */
    }
    try {
      return getAudit().recent(1).length === 0 ? 0 : -1;
    } catch {
      return 0;
    }
  }

  /**
   * Build the force-graph payload. We synthesize from the audit-log (always
   * available, fast) and overlay typed-relation edges from gbrain entity
   * pages so the visible graph improves as gbrain accumulates extracted
   * links. When gbrain is empty the graph is just the audit synthesis.
   */
  async graph(opts: GraphOpts = {}): Promise<KGGraph> {
    const limit = opts.limit ?? 500;
    let events: SessionEvent[] = [];
    try {
      // Push `since` into the SQL query (recentSince) instead of filtering
      // after `recent(limit)`. The previous code hit LIMIT before applying
      // the time filter — with >limit recent events, `since` was silently
      // ignored and the graph was always the last `limit` events.
      events = opts.since
        ? getAudit().recentSince(opts.since, limit)
        : getAudit().recent(limit);
    } catch (err) {
      console.warn("[gbrain] graph: audit read failed:", (err as Error).message);
      return { nodes: [], edges: [] };
    }
    if (opts.actor) events = events.filter((e) => e.actor === opts.actor);
    const base = synthesizeGraph(events);

    // Overlay typed gbrain links if any entity pages exist
    try {
      const entitySlugs = await gbrainList({ type: "entity", limit: 50 });
      for (const line of entitySlugs) {
        const slug = line.split(/\s+/)[0];
        if (!slug) continue;
        const sub = await gbrainGraphQuery(slug, { depth: 2, direction: "both" });
        for (const n of sub.nodes) {
          const id = `gb:${n.slug}`;
          if (!base.nodes.find((x) => x.id === id)) {
            base.nodes.push({
              id,
              label: n.title ?? n.slug,
              group: "gbrain",
              episodes: 0,
              lastSeen: undefined,
            });
          }
        }
        for (const e of sub.edges) {
          base.edges.push({
            source: `gb:${e.from}`,
            target: `gb:${e.to}`,
            label: e.type,
            weight: 1,
          });
        }
      }
    } catch (err) {
      // Non-fatal — base graph already populated
      console.warn("[gbrain] graph overlay failed:", (err as Error).message);
    }

    return base;
  }
}

declare global {
  // eslint-disable-next-line no-var
  var __openclawKG: KGStore | undefined;
}

export function getKG(): KGStore {
  if (!globalThis.__openclawKG) {
    globalThis.__openclawKG = new KGStore();
  }
  return globalThis.__openclawKG;
}

// ---------------------------------------------------------------------------
// Page rendering for gbrain ingest
// ---------------------------------------------------------------------------

function pageSlug(sessionId: string, eventId: string): string {
  const sShort = sessionId.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 12) || "unknown";
  const eShort = eventId.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 16) || "evt";
  return `events/${sShort}/${eShort}`;
}

function renderPage(text: string, m: AddMetadata): string {
  const lines: string[] = [];
  lines.push("---");
  lines.push("type: event");
  lines.push(`actor: ${m.actor}`);
  lines.push(`action_type: ${m.actionType}`);
  lines.push(`session_id: ${m.sessionId}`);
  lines.push(`event_id: ${m.eventId}`);
  lines.push(`timestamp: ${m.timestamp}`);
  lines.push("tags: [event, openclaw, " + m.actor + "]");
  lines.push("auto_link: true");
  lines.push("---");
  lines.push("");
  lines.push(`# ${m.actionType} by ${m.actor}`);
  lines.push("");
  lines.push(text);
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Lightweight entity extraction + co-occurrence graph synthesis (audit-log
// fallback when gbrain hasn't built its own typed graph yet).
// ---------------------------------------------------------------------------

const PROPER_NOUN_RE = /\b([A-Z][a-zA-Z0-9]{2,})(?:\s+[A-Z][a-zA-Z0-9]+)*\b/g;
const PATH_RE = /(?:^|\s)((?:[~/]|\.{1,2}\/)[\w./\-@]+)/g;
const APP_RE = /\b(Slack|Notion|Gmail|Linear|Github|GitHub|Figma|VSCode|Chrome|Safari|Discord|Zoom|Calendar|Stripe|Cron)\b/g;

const STOP_NOUNS = new Set([
  "The", "This", "That", "These", "Those", "From", "When", "Where", "What",
  "Which", "While", "With", "Without", "Have", "Has", "Had", "Will", "Would",
  "Could", "Should", "Yes", "No", "Ok", "OK", "Sure", "Hello", "Hi",
]);

function extractEntities(text: string): string[] {
  if (!text) return [];
  const found = new Set<string>();
  for (const m of text.matchAll(APP_RE)) {
    found.add(`app:${m[1]}`);
  }
  for (const m of text.matchAll(PATH_RE)) {
    const p = m[1].trim();
    if (p.length > 2 && p.length < 200) found.add(`path:${p}`);
  }
  for (const m of text.matchAll(PROPER_NOUN_RE)) {
    const term = m[1];
    if (STOP_NOUNS.has(term)) continue;
    if (term.length < 3 || term.length > 40) continue;
    found.add(`ent:${term}`);
  }
  return Array.from(found).slice(0, 12);
}

function synthesizeGraph(events: SessionEvent[]): KGGraph {
  const nodes = new Map<string, KGNode>();
  const edgeMap = new Map<string, KGEdge>();
  const sessionEntities = new Map<string, Set<string>>();

  const sessionNodeId = (sid: string) => `session:${sid}`;
  const actorNodeId = (a: string) => `actor:${a}`;

  for (const e of events) {
    const sNode = sessionNodeId(e.sessionId);
    if (!nodes.has(sNode)) {
      nodes.set(sNode, {
        id: sNode,
        label: e.sessionId.slice(0, 8),
        group: "session",
        episodes: 0,
        lastSeen: e.timestamp,
      });
    }
    const sn = nodes.get(sNode);
    if (sn) {
      sn.episodes = (sn.episodes ?? 0) + 1;
      if (!sn.lastSeen || e.timestamp > sn.lastSeen) sn.lastSeen = e.timestamp;
    }

    const aNode = actorNodeId(e.actor);
    if (!nodes.has(aNode)) {
      nodes.set(aNode, {
        id: aNode,
        label: e.actor,
        group: "actor",
        episodes: 0,
        lastSeen: e.timestamp,
      });
    }
    const an = nodes.get(aNode);
    if (an) {
      an.episodes = (an.episodes ?? 0) + 1;
      if (!an.lastSeen || e.timestamp > an.lastSeen) an.lastSeen = e.timestamp;
    }

    addEdge(edgeMap, aNode, sNode, "in");

    const ents = extractEntities(e.text);
    let bag = sessionEntities.get(e.sessionId);
    if (!bag) {
      bag = new Set<string>();
      sessionEntities.set(e.sessionId, bag);
    }
    for (const ent of ents) {
      if (!nodes.has(ent)) {
        const [group, label] = ent.split(":", 2);
        nodes.set(ent, {
          id: ent,
          label: label ?? ent,
          group: group ?? "entity",
          episodes: 0,
          lastSeen: e.timestamp,
        });
      }
      const en = nodes.get(ent);
      if (en) {
        en.episodes = (en.episodes ?? 0) + 1;
        if (!en.lastSeen || e.timestamp > en.lastSeen) en.lastSeen = e.timestamp;
      }
      addEdge(edgeMap, sNode, ent, "mentions");
      for (const other of bag) {
        if (other !== ent) {
          addEdge(edgeMap, ent, other, "co");
        }
      }
      bag.add(ent);
    }
  }

  return {
    nodes: Array.from(nodes.values()),
    edges: Array.from(edgeMap.values()),
  };
}

function addEdge(
  edges: Map<string, KGEdge>,
  source: string,
  target: string,
  label: string,
): void {
  if (source === target) return;
  // Directed key: same source/target/label combination collapses but the
  // reverse direction stays distinct. Previously the alphabetical sort
  // collapsed `actor:user → session:abc` and `session:abc → actor:user`
  // into one edge whose orientation matched whichever call landed first,
  // making KG viz show arrows reversed for ~50% of edges.
  const key = `${source}|${target}|${label}`;
  const existing = edges.get(key);
  if (existing) {
    existing.weight = (existing.weight ?? 1) + 1;
    return;
  }
  edges.set(key, { source, target, label, weight: 1 });
}
