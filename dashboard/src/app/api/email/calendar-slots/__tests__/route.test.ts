import { test, expect, describe, mock, beforeEach, afterEach } from "bun:test";

// Mocks must be installed BEFORE the route module is imported.
class CalendarNotConnectedError extends Error {
  constructor(message = "calendar not connected") {
    super(message);
    this.name = "CalendarNotConnectedError";
  }
}

let findFreeSlotsImpl: (opts: {
  durationMin: number;
  window: { startISO: string; endISO: string };
  tz: string;
}) => Promise<Array<{ startISO: string; endISO: string }>>;
const findFreeSlotsMock = mock(
  (opts: {
    durationMin: number;
    window: { startISO: string; endISO: string };
    tz: string;
  }) => findFreeSlotsImpl(opts),
);

mock.module("@/lib/email/calendar", () => ({
  findFreeSlots: findFreeSlotsMock,
  CalendarNotConnectedError,
}));

// Audit module is best-effort and writes to a sqlite db; stub it out.
mock.module("@/server/audit", () => ({
  appendEvent: () => null,
}));

// Boot path touches sqlite; not under test here.
mock.module("@/server/boot", () => ({
  ensureBooted: async () => {},
}));

const ORIGINAL_TRUSTED = process.env.OPENCLAW_LOCAL_TRUSTED;
const ORIGINAL_TOKEN = process.env.OPENCLAW_TOKEN;

function makeReq(qs: Record<string, string>): Request {
  const search = new URLSearchParams(qs).toString();
  return new Request(
    `http://127.0.0.1:3000/api/email/calendar-slots?${search}`,
    {
      method: "GET",
      headers: {
        origin: "http://127.0.0.1:3000",
        authorization: "Bearer test-token-for-route-tests-12345",
      },
    },
  );
}

describe("GET /api/email/calendar-slots", () => {
  beforeEach(() => {
    process.env.OPENCLAW_TOKEN = "test-token-for-route-tests-12345";
    process.env.OPENCLAW_LOCAL_TRUSTED = "false";
    findFreeSlotsMock.mockClear();
    findFreeSlotsImpl = async () => [];
  });
  afterEach(() => {
    if (ORIGINAL_TRUSTED === undefined) delete process.env.OPENCLAW_LOCAL_TRUSTED;
    else process.env.OPENCLAW_LOCAL_TRUSTED = ORIGINAL_TRUSTED;
    if (ORIGINAL_TOKEN === undefined) delete process.env.OPENCLAW_TOKEN;
    else process.env.OPENCLAW_TOKEN = ORIGINAL_TOKEN;
  });

  test("happy path: returns 200 with { slots }", async () => {
    const slots = [
      { startISO: "2025-05-04T09:00:00.000Z", endISO: "2025-05-04T09:30:00.000Z" },
      { startISO: "2025-05-04T09:30:00.000Z", endISO: "2025-05-04T10:00:00.000Z" },
    ];
    findFreeSlotsImpl = async () => slots;
    const { GET } = await import("../route");
    const res = await GET(
      makeReq({
        durationMin: "30",
        windowStart: "2025-05-04T09:00:00.000Z",
        windowEnd: "2025-05-04T17:00:00.000Z",
        tz: "America/Los_Angeles",
      }),
      {} as unknown as never,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { slots: typeof slots };
    expect(body.slots).toEqual(slots);
    expect(findFreeSlotsMock).toHaveBeenCalledTimes(1);
    const callArgs = findFreeSlotsMock.mock.calls[0]?.[0];
    expect(callArgs?.durationMin).toBe(30);
    expect(callArgs?.window.startISO).toBe("2025-05-04T09:00:00.000Z");
    expect(callArgs?.window.endISO).toBe("2025-05-04T17:00:00.000Z");
    expect(callArgs?.tz).toBe("America/Los_Angeles");
  });

  test("missing credentials: returns 503 with action: run-oauth", async () => {
    findFreeSlotsImpl = async () => {
      throw new CalendarNotConnectedError();
    };
    const { GET } = await import("../route");
    const res = await GET(
      makeReq({
        durationMin: "30",
        windowStart: "2025-05-04T09:00:00.000Z",
        windowEnd: "2025-05-04T17:00:00.000Z",
        tz: "UTC",
      }),
      {} as unknown as never,
    );
    expect(res.status).toBe(503);
    const body = (await res.json()) as { error: string; action?: string };
    expect(body.action).toBe("run-oauth");
    expect(body.error).toMatch(/calendar/i);
  });

  test("invalid durationMin: 400, lib not invoked", async () => {
    const { GET } = await import("../route");
    const res = await GET(
      makeReq({
        durationMin: "not-a-number",
        windowStart: "2025-05-04T09:00:00.000Z",
        windowEnd: "2025-05-04T17:00:00.000Z",
        tz: "UTC",
      }),
      {} as unknown as never,
    );
    expect(res.status).toBe(400);
    expect(findFreeSlotsMock).toHaveBeenCalledTimes(0);
  });

  test("invalid windowStart: 400", async () => {
    const { GET } = await import("../route");
    const res = await GET(
      makeReq({
        durationMin: "30",
        windowStart: "totally bogus",
        windowEnd: "2025-05-04T17:00:00.000Z",
        tz: "UTC",
      }),
      {} as unknown as never,
    );
    expect(res.status).toBe(400);
    expect(findFreeSlotsMock).toHaveBeenCalledTimes(0);
  });

  test("missing all query params: 400", async () => {
    const { GET } = await import("../route");
    const res = await GET(makeReq({}), {} as unknown as never);
    expect(res.status).toBe(400);
    expect(findFreeSlotsMock).toHaveBeenCalledTimes(0);
  });

  test("auth required: 401 when no bearer", async () => {
    const { GET } = await import("../route");
    const req = new Request(
      "http://127.0.0.1:3000/api/email/calendar-slots?durationMin=30&windowStart=2025-05-04T09:00:00.000Z&windowEnd=2025-05-04T17:00:00.000Z&tz=UTC",
      { method: "GET", headers: { origin: "http://127.0.0.1:3000" } },
    );
    const res = await GET(req, {} as unknown as never);
    expect(res.status).toBe(401);
    expect(findFreeSlotsMock).toHaveBeenCalledTimes(0);
  });

  test("unexpected error: 500", async () => {
    findFreeSlotsImpl = async () => {
      throw new Error("freeBusy query failed: HTTP 500");
    };
    const { GET } = await import("../route");
    const res = await GET(
      makeReq({
        durationMin: "30",
        windowStart: "2025-05-04T09:00:00.000Z",
        windowEnd: "2025-05-04T17:00:00.000Z",
        tz: "UTC",
      }),
      {} as unknown as never,
    );
    expect(res.status).toBe(500);
  });
});
