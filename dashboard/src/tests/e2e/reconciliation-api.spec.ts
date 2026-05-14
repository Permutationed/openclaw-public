import { test, expect } from "playwright/test";

const BASE = "http://localhost:3000";
const TOKEN =
  process.env.OPENCLAW_TOKEN ?? "openclaw-e2e-token-1234567890abcdef";
const AUTH = { Authorization: `Bearer ${TOKEN}` };

test("GET /api/reconciliation/status returns expected shape", async ({ request }) => {
  const res = await request.get(`${BASE}/api/reconciliation/status`, {
    headers: AUTH,
  });
  expect(res.ok()).toBe(true);
  const j = await res.json();
  expect(j).toHaveProperty("running");
  expect(j).toHaveProperty("cyclesToday");
  expect(j).toHaveProperty("autoCorrectsToday");
  expect(j).toHaveProperty("hyperQuestionsAnsweredToday");
  expect(j.qwen).toBeDefined();
  expect(typeof j.qwen.model).toBe("string");
  expect(j.granola).toBeDefined();
});

test("GET /api/reconciliation/sources returns probe shape", async ({ request }) => {
  const res = await request.get(`${BASE}/api/reconciliation/sources`, {
    headers: AUTH,
  });
  expect(res.ok()).toBe(true);
  const j = await res.json();
  expect(j).toHaveProperty("granola");
  expect(j).toHaveProperty("email");
  expect(j).toHaveProperty("hyper");
  expect(typeof j.granola.ok).toBe("boolean");
});

test("GET /api/reconciliation/settings returns numeric defaults", async ({ request }) => {
  const res = await request.get(`${BASE}/api/reconciliation/settings`, {
    headers: AUTH,
  });
  expect(res.ok()).toBe(true);
  const j = await res.json();
  expect(typeof j.cycleIntervalMinutes).toBe("number");
  expect(typeof j.maxAutoCorrectsPerCycle).toBe("number");
  expect(typeof j.autoCorrectConfidenceThreshold).toBe("number");
});

test("POST /api/reconciliation/settings rejects out-of-range values with 400", async ({ request }) => {
  const res = await request.post(`${BASE}/api/reconciliation/settings`, {
    headers: AUTH,
    data: { cycleIntervalMinutes: 9999 },
  });
  expect(res.status()).toBe(400);
  const j = await res.json();
  expect(j.ok).toBe(false);
  expect(typeof j.error).toBe("string");
});

test("GET /api/reconciliation/audit returns events array", async ({ request }) => {
  const res = await request.get(`${BASE}/api/reconciliation/audit?limit=10`, {
    headers: AUTH,
  });
  expect(res.ok()).toBe(true);
  const j = await res.json();
  expect(j.ok).toBe(true);
  expect(Array.isArray(j.events)).toBe(true);
});

test("GET /api/reconciliation/pause returns enabled flag", async ({ request }) => {
  const res = await request.get(`${BASE}/api/reconciliation/pause`, {
    headers: AUTH,
  });
  expect(res.ok()).toBe(true);
  const j = await res.json();
  expect(typeof j.enabled).toBe("boolean");
});

test("POST /api/reconciliation/pause rejects bad body with 400", async ({ request }) => {
  const res = await request.post(`${BASE}/api/reconciliation/pause`, {
    headers: AUTH,
    data: { enabled: "not-a-bool" },
  });
  expect(res.status()).toBe(400);
});
