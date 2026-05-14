import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * M2 fix: the channel pacer GET, worker/status GET, and worker/start GET
 * routes were all unauthenticated. They must all be wrapped in
 * `withRouteAuth` so a local non-browser process can't fingerprint the
 * dashboard's worker state.
 */
describe("M2 — channel worker/pacer GET routes are auth-gated", () => {
  const ROOT = join(process.cwd(), "src/app/api/channels/[channel]");

  test("pacer GET wraps the handler in withRouteAuth", () => {
    const src = readFileSync(join(ROOT, "pacer/route.ts"), "utf8");
    expect(src).toContain('import { withRouteAuth }');
    // Match either `export const GET = withRouteAuth(` or
    // `export async function GET` immediately followed by the wrapper.
    expect(src).toMatch(/export const GET = withRouteAuth\(/);
  });

  test("worker/status GET wraps the handler in withRouteAuth", () => {
    const src = readFileSync(join(ROOT, "worker/status/route.ts"), "utf8");
    expect(src).toContain('import { withRouteAuth }');
    expect(src).toMatch(/export const GET = withRouteAuth\(/);
  });

  test("worker/start GET wraps the handler in withRouteAuth", () => {
    const src = readFileSync(join(ROOT, "worker/start/route.ts"), "utf8");
    expect(src).toContain('import { withRouteAuth }');
    // Both POST and GET must be wrapped.
    expect(src).toMatch(/export const GET = withRouteAuth\(/);
    expect(src).toMatch(/export const POST = withRouteAuth\(/);
  });
});
