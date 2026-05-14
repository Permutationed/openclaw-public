import { test, expect, describe, beforeEach, afterEach } from "bun:test";
import { POST } from "../route";
import { SESSION_COOKIE_NAME } from "@/lib/dashboard-session";

const ORIGINAL_TOKEN = process.env.OPENCLAW_TOKEN;

function makeReq(headers: Record<string, string>): Request {
  return new Request("http://127.0.0.1:3000/api/auth/login", {
    method: "POST",
    headers,
  });
}

describe("/api/auth/login — bearer→cookie exchange (Codex review #6)", () => {
  beforeEach(() => {
    process.env.OPENCLAW_TOKEN = "test-token-abcdef0123456789";
  });
  afterEach(() => {
    if (ORIGINAL_TOKEN === undefined) delete process.env.OPENCLAW_TOKEN;
    else process.env.OPENCLAW_TOKEN = ORIGINAL_TOKEN;
  });

  test("valid bearer → 204 + Set-Cookie with the session cookie", async () => {
    const res = await POST(
      makeReq({ authorization: "Bearer test-token-abcdef0123456789" }),
    );
    expect(res.status).toBe(204);
    const setCookie = res.headers.get("Set-Cookie") || "";
    expect(setCookie).toContain(`${SESSION_COOKIE_NAME}=`);
    expect(setCookie).toContain("HttpOnly");
    expect(setCookie).toContain("SameSite=Strict");
  });

  test("missing Authorization → 401, no cookie", async () => {
    const res = await POST(makeReq({}));
    expect(res.status).toBe(401);
    expect(res.headers.get("Set-Cookie")).toBeNull();
  });

  test("wrong bearer → 401, no cookie", async () => {
    const res = await POST(
      makeReq({ authorization: "Bearer wrong-token-xxxxxxxxxxxxxxxxxx" }),
    );
    expect(res.status).toBe(401);
    expect(res.headers.get("Set-Cookie")).toBeNull();
  });

  test("server token unavailable or invalid -> 503", async () => {
    process.env.OPENCLAW_TOKEN = "short";
    const res = await POST(
      makeReq({ authorization: "Bearer anything" }),
    );
    expect(res.status).toBe(503);
  });

  test("Codex regression: anonymous request (no bearer) cannot obtain a cookie", async () => {
    const res = await POST(makeReq({ origin: "http://127.0.0.1:3000" }));
    expect(res.status).toBe(401);
    expect(res.headers.get("Set-Cookie")).toBeNull();
  });
});
