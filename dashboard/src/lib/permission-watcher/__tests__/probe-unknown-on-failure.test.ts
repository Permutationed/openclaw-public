import { test, expect, describe } from "bun:test";
import { checkPermission } from "../index";

describe("BUG_AUDIT #023: probe error returns unknown not granted", () => {
  test("returns granted when probe resolves", async () => {
    const result = await checkPermission({ probe: async () => "granted" });
    expect(result).toBe("granted");
  });

  test("returns denied when probe resolves denied", async () => {
    const result = await checkPermission({ probe: async () => "denied" });
    expect(result).toBe("denied");
  });

  test("returns unknown when probe rejects (Automation access error)", async () => {
    const result = await checkPermission({
      probe: async () => {
        throw new Error("osascript: 1743: Not allowed to send Apple events");
      },
    });
    expect(result).toBe("unknown");
  });

  test("returns unknown when probe throws synchronously wrapped error", async () => {
    const result = await checkPermission({
      probe: async () => {
        throw new Error("execution error: Not authorized");
      },
    });
    expect(result).toBe("unknown");
  });
});
