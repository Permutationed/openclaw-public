const HOMEPAGE_BUDGET_BYTES = 4_000;
const ABOUT_BUDGET_BYTES = 2_000;
const TOTAL_BUDGET_BYTES = HOMEPAGE_BUDGET_BYTES + ABOUT_BUDGET_BYTES + 100; // headroom for separator
const MAX_RAW_HTML_BYTES = 256 * 1024;
const DEFAULT_TIMEOUT_MS = 8_000;

export type Fetcher = (url: string, init?: RequestInit) => Promise<Response>;

export interface ScrapeWebsiteOpts {
  /** Inject a fake for tests. Defaults to global `fetch`. */
  fetcher?: Fetcher;
  /** Per-request timeout. Default 8s. */
  timeoutMs?: number;
  /**
   * BUG_AUDIT #077: maximum raw bytes to buffer per page. If the streamed
   * response exceeds this, throw "response too large" before completing the
   * read. Defaults to MAX_RAW_HTML_BYTES (256 KiB).
   */
  capBytes?: number;
}

export interface WebsiteScrapeResult {
  ok: boolean;
  /** Concatenated visible text from homepage + /about. Empty on failure. */
  text: string;
  /** URLs that returned a 200 and contributed to `text`. */
  pagesFetched: string[];
  error?: string;
}

/**
 * Strip HTML to a plain-text approximation. Removes <script>, <style>, and
 * HTML comments first, then opening/closing tags. Decodes a small set of
 * named entities and numeric refs. Collapses whitespace.
 */
export function htmlToText(html: string): string {
  if (!html) return "";
  let s = html;
  s = s.replace(/<!--[\s\S]*?-->/g, " ");
  s = s.replace(/<script[\s\S]*?<\/script>/gi, " ");
  s = s.replace(/<style[\s\S]*?<\/style>/gi, " ");
  s = s.replace(/<noscript[\s\S]*?<\/noscript>/gi, " ");
  s = s.replace(/<[^>]+>/g, " ");
  s = s.replace(/&nbsp;/gi, " ");
  s = s.replace(/&amp;/gi, "&");
  s = s.replace(/&lt;/gi, "<");
  s = s.replace(/&gt;/gi, ">");
  s = s.replace(/&quot;/gi, '"');
  s = s.replace(/&#39;/gi, "'");
  s = s.replace(/&#x?[0-9a-f]+;/gi, " ");
  s = s.replace(/\s+/g, " ");
  return s.trim();
}

function normalizeDomain(raw: string): string | null {
  const d = String(raw ?? "").trim().toLowerCase().replace(/^https?:\/\//, "").replace(/^www\./, "").replace(/\/.*$/, "");
  if (!d || !/^[a-z0-9.-]+\.[a-z]{2,}$/.test(d)) return null;
  return d;
}

async function fetchPage(
  url: string,
  fetcher: Fetcher,
  timeoutMs: number,
  capBytes: number,
): Promise<{ ok: boolean; html: string }> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetcher(url, { signal: ctrl.signal, redirect: "follow" });
    if (!res.ok) return { ok: false, html: "" };
    const ct = res.headers.get("content-type") ?? "";
    if (ct && !/text\/html|application\/xhtml/i.test(ct)) return { ok: false, html: "" };
    // BUG_AUDIT #077: stream body with a running byte counter. Abort and throw
    // if the total exceeds capBytes BEFORE buffering all bytes. Previously
    // arrayBuffer() was called unconditionally which forced full buffering
    // regardless of the cap — hostile/broken sites could exhaust memory.
    if (res.body) {
      const reader = res.body.getReader();
      const chunks: Uint8Array[] = [];
      let total = 0;
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          total += value.byteLength;
          if (total > capBytes) {
            reader.cancel().catch(() => undefined);
            throw new Error(`response too large: ${total} bytes exceeds cap ${capBytes}`);
          }
          chunks.push(value);
        }
      } finally {
        reader.releaseLock();
      }
      // Merge chunks and decode.
      const merged = new Uint8Array(total);
      let offset = 0;
      for (const chunk of chunks) {
        merged.set(chunk, offset);
        offset += chunk.byteLength;
      }
      return { ok: true, html: new TextDecoder("utf-8", { fatal: false }).decode(merged) };
    }
    // Fallback for environments where res.body is null.
    const buf = await res.arrayBuffer();
    if (buf.byteLength > capBytes) {
      throw new Error(`response too large: ${buf.byteLength} bytes exceeds cap ${capBytes}`);
    }
    return { ok: true, html: new TextDecoder("utf-8", { fatal: false }).decode(buf) };
  } catch (err) {
    // Re-throw "too large" errors so callers can surface them.
    if ((err as Error).message?.includes("too large")) throw err;
    return { ok: false, html: "" };
  } finally {
    clearTimeout(timer);
  }
}

export async function scrapeCompanyWebsite(
  domain: string,
  opts: ScrapeWebsiteOpts = {},
): Promise<WebsiteScrapeResult> {
  const normalized = normalizeDomain(domain);
  if (!normalized) {
    return { ok: false, text: "", pagesFetched: [], error: `invalid domain: ${domain}` };
  }
  const fetcher: Fetcher = opts.fetcher ?? ((u, init) => fetch(u, init));
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const capBytes = opts.capBytes ?? MAX_RAW_HTML_BYTES;

  const homeUrl = `https://${normalized}/`;
  const aboutUrl = `https://${normalized}/about`;
  const pagesFetched: string[] = [];

  const home = await fetchPage(homeUrl, fetcher, timeoutMs, capBytes);
  if (!home.ok) {
    return { ok: false, text: "", pagesFetched, error: `homepage fetch failed for ${normalized}` };
  }
  pagesFetched.push(homeUrl);
  const homeText = htmlToText(home.html).slice(0, HOMEPAGE_BUDGET_BYTES);

  const about = await fetchPage(aboutUrl, fetcher, timeoutMs, capBytes);
  let aboutText = "";
  if (about.ok) {
    pagesFetched.push(aboutUrl);
    aboutText = htmlToText(about.html).slice(0, ABOUT_BUDGET_BYTES);
  }

  const combined = aboutText
    ? `${homeText}\n\n--- /about ---\n\n${aboutText}`
    : homeText;
  return { ok: true, text: combined.slice(0, TOTAL_BUDGET_BYTES), pagesFetched };
}
