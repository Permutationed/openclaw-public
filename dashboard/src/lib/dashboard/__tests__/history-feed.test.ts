import { describe, expect, it } from "vitest";
import { mergeHistory, type HistoryEvent } from "@/lib/dashboard/history-feed";

describe("mergeHistory", () => {
  it("merges multiple sources sorted by ts desc", () => {
    const a: HistoryEvent[] = [{ ts: 100, tag: "EMAIL",    text: "older email" }];
    const b: HistoryEvent[] = [{ ts: 300, tag: "LINKEDIN", text: "newer li" }];
    const c: HistoryEvent[] = [{ ts: 200, tag: "CODEX",    text: "middle"  }];
    const merged = mergeHistory([a, b, c]);
    expect(merged.map((e) => e.text)).toEqual(["newer li", "middle", "older email"]);
  });

  it("limits the feed to the requested length", () => {
    const events: HistoryEvent[] = Array.from({ length: 50 }, (_, i) => ({
      ts: i, tag: "SYSTEM", text: `e${i}`,
    }));
    const merged = mergeHistory([events], { limit: 10 });
    expect(merged).toHaveLength(10);
    expect(merged[0].text).toBe("e49");
  });
});
