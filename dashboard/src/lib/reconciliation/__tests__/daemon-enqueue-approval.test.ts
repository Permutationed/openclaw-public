import { describe, test, expect, mock } from "bun:test";
import { enqueueApproval } from "../daemon";

describe("enqueueApproval (BUG_AUDIT #029)", () => {
  test("POSTs to bridge /approval with bearer token", async () => {
    const post = mock(async () => ({ ok: true, status: 200 }));
    await enqueueApproval({
      agent: "reconcile",
      prompt: "Approve correction of row X?",
      context: "evidence: ...",
      httpPost: post,
    });
    expect(post).toHaveBeenCalledTimes(1);
    const call0 = post.mock.calls[0] as unknown as [string, RequestInit & { body: string }];
    const [url, init] = call0;
    expect(url).toContain("/approval");
    expect(init.method).toBe("POST");
    const body = JSON.parse(init.body as string);
    expect(body.agent).toBe("reconcile");
  });

  test("includes Authorization header with Bearer token", async () => {
    const post = mock(async () => ({ ok: true, status: 200 }));
    await enqueueApproval({
      agent: "reconcile",
      prompt: "test",
      context: "ctx",
      token: "secret-token-123",
      httpPost: post,
    });
    const [, init] = post.mock.calls[0] as unknown as [string, RequestInit];
    const headers = init.headers as Record<string, string>;
    expect(headers["Authorization"]).toBe("Bearer secret-token-123");
  });

  test("throws when bridge returns non-ok status", async () => {
    const post = mock(async () => ({ ok: false, status: 503 }));
    await expect(
      enqueueApproval({ agent: "reconcile", prompt: "p", context: "c", httpPost: post }),
    ).rejects.toThrow(/503/);
  });

  test("includes prompt and context in POST body", async () => {
    const post = mock(async () => ({ ok: true, status: 200 }));
    await enqueueApproval({
      agent: "reconcile",
      prompt: "Approve X?",
      context: "some evidence",
      httpPost: post,
    });
    const [, init] = post.mock.calls[0] as unknown as [string, RequestInit & { body: string }];
    const body = JSON.parse(init.body as string);
    expect(body.prompt).toBe("Approve X?");
    expect(body.context).toBe("some evidence");
  });
});
