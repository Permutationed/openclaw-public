import { describe, expect, test, mock } from "bun:test";
import { promises as fs } from "node:fs";
import { join } from "node:path";
import { env } from "@/lib/env";
import { loadTelegramToken, clearTelegramTokenCache, sendTelegram } from "../telegram";

const CFG_PATH = join(env.OPENCLAW_DIR, "openclaw.json");

async function withTokenConfig(token: string | null, action: () => Promise<void>) {
  // Snapshot current contents (if any) so we can restore.
  let prior: string | null = null;
  try { prior = await fs.readFile(CFG_PATH, "utf8"); } catch { /* missing */ }
  try {
    await fs.mkdir(env.OPENCLAW_DIR, { recursive: true });
    if (token === null) {
      try { await fs.unlink(CFG_PATH); } catch {}
    } else {
      const cfg = { channels: { telegram: { enabled: true, botToken: token } } };
      await fs.writeFile(CFG_PATH, JSON.stringify(cfg), "utf8");
    }
    clearTelegramTokenCache();
    await action();
  } finally {
    if (prior !== null) {
      await fs.writeFile(CFG_PATH, prior, "utf8");
    } else {
      try { await fs.unlink(CFG_PATH); } catch {}
    }
    clearTelegramTokenCache();
  }
}

describe("loadTelegramToken (BUG #31 medium cache key)", () => {
  test("size-aware cache invalidates when token length changes", async () => {
    await withTokenConfig("aaaa", async () => {
      const t1 = await loadTelegramToken();
      expect(t1).toBe("aaaa");
      // Different token of different length → different file size → cache miss.
      const cfg = { channels: { telegram: { enabled: true, botToken: "bbbbbbbb" } } };
      await fs.writeFile(CFG_PATH, JSON.stringify(cfg), "utf8");
      const t2 = await loadTelegramToken();
      expect(t2).toBe("bbbbbbbb");
    });
  });

  test("missing file returns null and caches the negative", async () => {
    await withTokenConfig(null, async () => {
      const t1 = await loadTelegramToken();
      expect(t1).toBeNull();
      const t2 = await loadTelegramToken();
      expect(t2).toBeNull();
    });
  });
});

describe("loadTelegramToken (M18 — reject openclaw.example.json placeholder)", () => {
  test("literal `<REDACTED>` is treated as missing, not authenticated", async () => {
    await withTokenConfig("<REDACTED>", async () => {
      const t = await loadTelegramToken();
      expect(t).toBeNull();
    });
  });

  test("case-insensitive `<redacted>` variants are also rejected", async () => {
    await withTokenConfig("<redacted>", async () => {
      const t = await loadTelegramToken();
      expect(t).toBeNull();
    });
    await withTokenConfig("< REDACTED >", async () => {
      const t = await loadTelegramToken();
      expect(t).toBeNull();
    });
  });

  test("real-looking tokens still load", async () => {
    await withTokenConfig("123456:fake-but-not-redacted", async () => {
      const t = await loadTelegramToken();
      expect(t).toBe("123456:fake-but-not-redacted");
    });
  });
});

describe("sendTelegram (BUG #32 medium content-type check)", () => {
  test("HTML 5xx body surfaces HTTP status, not JSON parser error", async () => {
    // Mock global fetch returning HTML 502.
    const origFetch = globalThis.fetch;
    globalThis.fetch = mock(async () =>
      new Response("<html><body>Bad gateway</body></html>", {
        status: 502,
        headers: { "content-type": "text/html; charset=utf-8" },
      }),
    ) as unknown as typeof fetch;
    try {
      await withTokenConfig("test-token", async () => {
        const r = await sendTelegram({ chatId: "12345", text: "hi" });
        expect(r.ok).toBe(false);
        // Should NOT contain "Unexpected token" (the JSON parser error).
        expect(r.error).toBeDefined();
        expect(r.error!).not.toContain("Unexpected token");
        expect(r.error!).toContain("502");
      });
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  test("JSON 200 with ok:false returns description as error", async () => {
    const origFetch = globalThis.fetch;
    globalThis.fetch = mock(async () =>
      new Response(JSON.stringify({ ok: false, description: "chat not found" }), {
        status: 400,
        headers: { "content-type": "application/json" },
      }),
    ) as unknown as typeof fetch;
    try {
      await withTokenConfig("test-token", async () => {
        const r = await sendTelegram({ chatId: "12345", text: "hi" });
        expect(r.ok).toBe(false);
        expect(r.error).toBe("chat not found");
      });
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  test("JSON 200 with ok:true returns messageId", async () => {
    const origFetch = globalThis.fetch;
    globalThis.fetch = mock(async () =>
      new Response(JSON.stringify({ ok: true, result: { message_id: 42 } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    ) as unknown as typeof fetch;
    try {
      await withTokenConfig("test-token", async () => {
        const r = await sendTelegram({ chatId: "12345", text: "hi" });
        expect(r.ok).toBe(true);
        expect(r.messageId).toBe(42);
      });
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});
