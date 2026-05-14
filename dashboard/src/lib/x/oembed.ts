import { fetchWithTimeout } from "@/lib/with-timeout";

interface OembedResponse {
  author_name?: string;
  author_url?: string;
  html?: string;
}

export interface TweetContext {
  text: string;
  authorName?: string;
  authorHandle?: string;
}

const TWEET_TEXT_RE = /<p[^>]*>([\s\S]*?)<\/p>/gi;
const HANDLE_RE = /(?:twitter\.com|x\.com)\/([^/?#]+)/i;

function stripHtml(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, "")
    .replace(/<style[\s\S]*?<\/style>/gi, "")
    .replace(/<br[^>]*>/gi, "\n")
    .replace(/<a[^>]*>(.*?)<\/a>/gi, "$1")
    .replace(/<[^>]+>/g, "")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&nbsp;/g, " ")
    .replace(/&hellip;/g, "…")
    .replace(/&mdash;/g, "—")
    .replace(/&ndash;/g, "–")
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(parseInt(d, 10)))
    .trim();
}

// Defense-in-depth allowlist: oembed reflects URL HTML into the prompt; reject non-twitter/x hosts at the boundary.
const ALLOWED_HOSTS = new Set([
  "twitter.com",
  "x.com",
  "www.twitter.com",
  "www.x.com",
  "mobile.twitter.com",
  "mobile.x.com",
]);

function isAllowedTweetUrl(url: string): boolean {
  try {
    const u = new URL(url);
    if (u.protocol !== "https:" && u.protocol !== "http:") return false;
    return ALLOWED_HOSTS.has(u.host.toLowerCase());
  } catch {
    return false;
  }
}

export async function fetchTweetContext(url: string): Promise<TweetContext | null> {
  if (!isAllowedTweetUrl(url)) return null;
  const oembedUrl = `https://publish.twitter.com/oembed?url=${encodeURIComponent(url)}&omit_script=1&hide_thread=1`;
  try {
    const r = await fetchWithTimeout(oembedUrl, { timeoutMs: 8_000 });
    if (!r.ok) return null;
    const j = (await r.json()) as OembedResponse;
    if (!j.html) return null;
    // Concatenate every <p> — long-form tweets (X Premium) wrap each paragraph separately.
    const matches = [...j.html.matchAll(TWEET_TEXT_RE)];
    if (matches.length === 0) return null;
    const text = matches.map((m) => stripHtml(m[1])).join("\n\n").trim();
    if (!text) return null;
    const handleMatch = j.author_url?.match(HANDLE_RE);
    return {
      text,
      authorName: j.author_name,
      authorHandle: handleMatch ? handleMatch[1] : undefined,
    };
  } catch {
    return null;
  }
}
