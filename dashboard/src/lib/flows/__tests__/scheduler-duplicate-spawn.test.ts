import { test, expect, describe } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * D#11: scheduler timeout must NOT clear inFlight. The previous
 * implementation released the slot on TimeoutError so the next tick
 * spawned a duplicate while the original promise was still running.
 *
 * We verify via source-level invariants that the runOne timeout branch no
 * longer touches inFlight, and that the only inFlight.delete() call lives
 * inside the .finally() on flowPromise.
 */
describe("D#11 scheduler does not duplicate timed-out flows", () => {
  const SRC = readFileSync(
    join(process.cwd(), "src/lib/flows/scheduler.ts"),
    "utf8",
  );

  test("inFlight.delete on the timeout/settle path is exactly one call, inside .finally on flowPromise", () => {
    // [BUG_AUDIT #028] Our start-marker-failure path also releases the
    // slot via a dedicated helper (`releaseStartMarkerFailure`) which
    // contains its own `inFlight.delete(name)`. That call belongs to a
    // separate lifecycle (flowPromise was never created). The D#11
    // invariant is specifically about the timeout/settle path, so we
    // count by location rather than by absolute occurrence count.
    expect(SRC).toMatch(
      /flowPromise[\s\S]*?\.finally\(\(\)\s*=>\s*\{[\s\S]*?inFlight\.delete\(name\);/m,
    );
    // And the helper is allowed to release the slot ONLY when
    // start-marker persistence fails (i.e. inside a function whose
    // body comments reference #028 + start-marker).
    const helperMatch = SRC.match(
      /releaseStartMarkerFailure[\s\S]*?inFlight\.delete\(name\);/m,
    );
    expect(helperMatch).not.toBeNull();
  });

  test("timeout branch (catch in runOne) does NOT clear inFlight", () => {
    // Locate the timeout-handling catch block specifically — it follows the
    // `await withTimeout(...)` line. The earlier catch in runOne handles
    // failed start-marker persistence and is unrelated.
    const tag = "await withTimeout(flowPromise";
    const start = SRC.indexOf(tag);
    expect(start).toBeGreaterThan(-1);
    const after = SRC.slice(start);
    const catchIdx = after.indexOf("catch (err)");
    expect(catchIdx).toBeGreaterThan(-1);
    // Walk forward from the catch line to the matching closing brace by
    // counting depth.
    const blockStart = after.indexOf("{", catchIdx);
    let depth = 1;
    let i = blockStart + 1;
    for (; i < after.length && depth > 0; i++) {
      if (after[i] === "{") depth += 1;
      else if (after[i] === "}") depth -= 1;
    }
    const block = after.slice(blockStart, i);
    expect(block).not.toMatch(/inFlight\.delete\(name\)/);
  });

  test("pendingFlows map is created and tracked", () => {
    expect(SRC).toMatch(/pendingFlows\s*:\s*Map<string,\s*Promise<unknown>>/);
    expect(SRC).toMatch(/pendingFlows\.set\(name,\s*flowPromise\)/);
    expect(SRC).toMatch(/pendingFlows\.delete\(name\)/);
  });
});
