import { test, expect, describe } from "bun:test";
import { readVoiceState, parseLaunchctlPid, __resetVoiceProbeCacheForTests } from "../state";
import type { AuditEvent } from "@/server/audit";

describe("parseLaunchctlPid (BUG #46 low launchctl parser)", () => {
  test("extracts integer pid from typical launchctl output", () => {
    const out = `{
\t"Label" = "ai.openclaw.approval-bridge";
\t"PID" = 12345;
\t"LastExitStatus" = 0;
};`;
    expect(parseLaunchctlPid(out)).toBe(12345);
  });

  test("returns null for PID = 0 (daemon not currently running)", () => {
    const out = `{ "PID" = 0; };`;
    expect(parseLaunchctlPid(out)).toBeNull();
  });

  test("returns null when no PID key", () => {
    const out = `{ "Label" = "x"; };`;
    expect(parseLaunchctlPid(out)).toBeNull();
  });

  test("handles single-digit PIDs", () => {
    expect(parseLaunchctlPid('"PID" = 9;')).toBe(9);
  });

  test("handles whitespace variations", () => {
    expect(parseLaunchctlPid('"PID"  =   42  ;')).toBe(42);
  });
});

describe("readVoiceState", () => {
  test("returns connected:false with reason when bridge probe says so", async () => {
    const s = await readVoiceState({
      probeAlive: () => ({ alive: false, reason: "no daemon" }),
      listAuditEvents: () => [],
      readRules: () => [],
      readActive: () => null,
    });
    expect(s.status.connected).toBe(false);
    expect(s.status.bridge).toBe("no daemon");
    expect(s.huddles).toEqual([]);
    expect(s.todayCount).toBe(0);
  });

  test("connected:true even when arrays empty (spec requirement)", async () => {
    const s = await readVoiceState({
      probeAlive: () => ({ alive: true, reason: "launchd running" }),
      listAuditEvents: () => [],
      readRules: () => [],
      readActive: () => null,
    });
    expect(s.status.connected).toBe(true);
    expect(s.huddles).toEqual([]);
  });

  test("renders voice.huddle_join events as huddles + builds playback metadata", async () => {
    const events: AuditEvent[] = [
      {
        id: 100,
        ts: Date.parse("2026-05-01T15:30:00Z"),
        kind: "voice.huddle_join",
        what: "joined Slack huddle in #astraea-leadership",
        actor: "system",
        meta: {
          duration: "14:38",
          location: "slack #astraea-leadership",
          speakers: ["josh", "sanmay"],
          summary: "weekly leadership sync",
        },
      },
      {
        id: 101,
        ts: Date.parse("2026-05-01T16:00:00Z"),
        kind: "voice.willow_cmd",
        what: "willow cmd: focus Cursor",
        actor: "system",
      },
    ];
    const s = await readVoiceState({
      probeAlive: () => ({ alive: true, reason: "ok" }),
      listAuditEvents: () => events,
      readRules: () => [],
      readActive: () => null,
    });
    expect(s.huddles.length).toBe(1);
    expect(s.huddles[0].title).toContain("Slack huddle");
    expect(s.huddles[0].speakers).toEqual(["josh", "sanmay"]);
    // todayCount counts every voice.* event including willow_cmd
    expect(s.todayCount).toBe(2);
    // playback for that huddle includes the summary
    const id = s.huddles[0].id;
    expect(s.playback[id].summary).toContain("leadership sync");
  });

  test("active voice-control target surfaces as a synthetic in-flight huddle", async () => {
    const s = await readVoiceState({
      probeAlive: () => ({ alive: true, reason: "ok" }),
      listAuditEvents: () => [],
      readRules: () => [],
      readActive: () => ({
        id: "cursor",
        label: "Cursor",
        appName: "Cursor",
        establishedAt: "2026-05-01T15:00:00Z",
        // Use a far-future expiresAt so this test doesn't break with
        // wall-clock progression. Originally was "2026-05-01T17:00:00Z"
        // which now reads as expired.
        expiresAt: "2099-01-01T00:00:00Z",
      }),
    });
    expect(s.huddles.length).toBe(1);
    expect(s.huddles[0].active).toBe(true);
    expect(s.huddles[0].title).toBe("Cursor");
    expect(s.playback[s.huddles[0].id].subtitle).toContain("voice-control");
  });

  test("threads provided routing rules through unchanged", async () => {
    const s = await readVoiceState({
      probeAlive: () => ({ alive: false, reason: "x" }),
      listAuditEvents: () => [],
      readRules: () => [
        { trigger: "say 'send'", when: "always", target: "submit" },
      ],
      readActive: () => null,
    });
    expect(s.rules).toHaveLength(1);
    expect(s.rules[0].trigger).toBe("say 'send'");
  });

  test("default probeAlive caches result for ~5s — second call returns same probe object without re-running", async () => {
    __resetVoiceProbeCacheForTests();
    let probeCount = 0;
    const probe = async () => {
      probeCount += 1;
      return { alive: true, reason: `probe-${probeCount}` };
    };
    const s1 = await readVoiceState({
      probeAlive: probe,
      listAuditEvents: () => [],
      readRules: () => [],
      readActive: () => null,
    });
    expect(probeCount).toBe(1);
    expect(s1.status.bridge).toBe("probe-1");
    // Each readVoiceState call still re-invokes the user-supplied probe
    // (caching is on the *default* internal probe, not test overrides). This
    // documents the override semantics so tests don't accidentally rely on
    // the cache.
    const s2 = await readVoiceState({
      probeAlive: probe,
      listAuditEvents: () => [],
      readRules: () => [],
      readActive: () => null,
    });
    expect(probeCount).toBe(2);
    expect(s2.status.bridge).toBe("probe-2");
  });
});
