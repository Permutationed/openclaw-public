/**
 * codepoint-length.ts — pure UTF-16-aware character counter, safe to
 * import from client components.
 *
 * Split out from `lib/x/rules.ts` because that file pulls in `node:fs`
 * at the top, which webpack/turbopack refuse to chunk into a client
 * bundle. The X reply UI needs to count codepoints client-side (length
 * indicator under the textarea), so the pure helper lives here.
 *
 * `[...text].length` iterates by codepoint (not UTF-16 code units), so
 * "💬".length === 2 but `codepointLength("💬") === 1` — matches what
 * Twitter/X's character counter shows.
 */

export function codepointLength(text: string): number {
  return [...text].length;
}
