import { test, expect, mock } from "bun:test";
import {
  findFreeSlots,
  CalendarNotConnectedError,
  subtractBusyIntervals,
  chunkGapsIntoSlots,
  roundUpToBoundary,
  type CalendarCredentials,
  type FetchLike,
  type Slot,
} from "../calendar";

const FAKE_CREDS: CalendarCredentials = {
  refreshToken: "1//refresh-token-xyz",
  clientId: "fake-client-id.apps.googleusercontent.com",
  clientSecret: "fake-client-secret",
};

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

test("subtractBusyIntervals removes a single busy block from the middle", () => {
  const window = {
    startISO: "2025-05-04T09:00:00.000Z",
    endISO: "2025-05-04T17:00:00.000Z",
  };
  const busy = [
    { start: "2025-05-04T11:00:00.000Z", end: "2025-05-04T12:00:00.000Z" },
  ];
  const gaps = subtractBusyIntervals(window, busy);
  expect(gaps).toEqual([
    { startISO: "2025-05-04T09:00:00.000Z", endISO: "2025-05-04T11:00:00.000Z" },
    { startISO: "2025-05-04T12:00:00.000Z", endISO: "2025-05-04T17:00:00.000Z" },
  ]);
});

test("subtractBusyIntervals returns the full window when busy is empty", () => {
  const window = {
    startISO: "2025-05-04T09:00:00.000Z",
    endISO: "2025-05-04T17:00:00.000Z",
  };
  const gaps = subtractBusyIntervals(window, []);
  expect(gaps).toEqual([
    { startISO: "2025-05-04T09:00:00.000Z", endISO: "2025-05-04T17:00:00.000Z" },
  ]);
});

test("subtractBusyIntervals returns [] when busy covers the entire window", () => {
  const window = {
    startISO: "2025-05-04T09:00:00.000Z",
    endISO: "2025-05-04T17:00:00.000Z",
  };
  const busy = [
    { start: "2025-05-04T08:00:00.000Z", end: "2025-05-04T18:00:00.000Z" },
  ];
  expect(subtractBusyIntervals(window, busy)).toEqual([]);
});

test("subtractBusyIntervals merges overlapping busy intervals", () => {
  const window = {
    startISO: "2025-05-04T09:00:00.000Z",
    endISO: "2025-05-04T17:00:00.000Z",
  };
  const busy = [
    { start: "2025-05-04T10:00:00.000Z", end: "2025-05-04T11:30:00.000Z" },
    { start: "2025-05-04T11:00:00.000Z", end: "2025-05-04T12:00:00.000Z" },
    { start: "2025-05-04T14:00:00.000Z", end: "2025-05-04T15:00:00.000Z" },
  ];
  expect(subtractBusyIntervals(window, busy)).toEqual([
    { startISO: "2025-05-04T09:00:00.000Z", endISO: "2025-05-04T10:00:00.000Z" },
    { startISO: "2025-05-04T12:00:00.000Z", endISO: "2025-05-04T14:00:00.000Z" },
    { startISO: "2025-05-04T15:00:00.000Z", endISO: "2025-05-04T17:00:00.000Z" },
  ]);
});

test("subtractBusyIntervals clips busy intervals that extend outside the window", () => {
  const window = {
    startISO: "2025-05-04T09:00:00.000Z",
    endISO: "2025-05-04T17:00:00.000Z",
  };
  const busy = [
    { start: "2025-05-04T08:00:00.000Z", end: "2025-05-04T10:00:00.000Z" },
    { start: "2025-05-04T16:30:00.000Z", end: "2025-05-04T19:00:00.000Z" },
  ];
  expect(subtractBusyIntervals(window, busy)).toEqual([
    { startISO: "2025-05-04T10:00:00.000Z", endISO: "2025-05-04T16:30:00.000Z" },
  ]);
});

test("roundUpToBoundary rounds a Date up to the next 30-minute boundary", () => {
  const t = new Date("2025-05-04T09:07:00.000Z");
  expect(roundUpToBoundary(t, 30).toISOString()).toBe(
    "2025-05-04T09:30:00.000Z",
  );
  const onBoundary = new Date("2025-05-04T09:30:00.000Z");
  expect(roundUpToBoundary(onBoundary, 30).toISOString()).toBe(
    "2025-05-04T09:30:00.000Z",
  );
});

test("chunkGapsIntoSlots emits 30-minute slots inside a gap", () => {
  const gaps = [
    { startISO: "2025-05-04T09:00:00.000Z", endISO: "2025-05-04T10:30:00.000Z" },
  ];
  const slots = chunkGapsIntoSlots(gaps, { durationMin: 30, boundaryMin: 30 });
  expect(slots).toEqual([
    { startISO: "2025-05-04T09:00:00.000Z", endISO: "2025-05-04T09:30:00.000Z" },
    { startISO: "2025-05-04T09:30:00.000Z", endISO: "2025-05-04T10:00:00.000Z" },
    { startISO: "2025-05-04T10:00:00.000Z", endISO: "2025-05-04T10:30:00.000Z" },
  ]);
});

test("chunkGapsIntoSlots discards gaps too small for the requested duration", () => {
  const gaps = [
    { startISO: "2025-05-04T09:00:00.000Z", endISO: "2025-05-04T09:20:00.000Z" },
  ];
  expect(
    chunkGapsIntoSlots(gaps, { durationMin: 30, boundaryMin: 30 }),
  ).toEqual([]);
});

test("chunkGapsIntoSlots rounds the start of each slot to the boundary", () => {
  const gaps = [
    { startISO: "2025-05-04T09:07:00.000Z", endISO: "2025-05-04T11:00:00.000Z" },
  ];
  const slots = chunkGapsIntoSlots(gaps, { durationMin: 60, boundaryMin: 30 });
  // 09:07 rounds up to 09:30; first 60-min slot 09:30-10:30; next 10:30-11:30
  // but 11:30 > 11:00 so only the first slot fits.
  expect(slots).toEqual([
    { startISO: "2025-05-04T09:30:00.000Z", endISO: "2025-05-04T10:30:00.000Z" },
  ]);
});

// ---------------------------------------------------------------------------
// findFreeSlots — high-level integration with mocked HTTP
// ---------------------------------------------------------------------------

function jsonResponse(body: unknown, init: ResponseInit = {}): Response {
  return new Response(JSON.stringify(body), {
    status: init.status ?? 200,
    headers: { "content-type": "application/json", ...(init.headers ?? {}) },
  });
}

test("findFreeSlots throws CalendarNotConnectedError when creds loader returns null", async () => {
  const fakeFetch = mock(async () => jsonResponse({}));
  await expect(
    findFreeSlots(
      {
        durationMin: 30,
        window: {
          startISO: "2025-05-04T09:00:00.000Z",
          endISO: "2025-05-04T17:00:00.000Z",
        },
        tz: "America/Los_Angeles",
      },
      {
        loadCredentials: async () => null,
        fetch: fakeFetch as unknown as FetchLike,
      },
    ),
  ).rejects.toBeInstanceOf(CalendarNotConnectedError);
  expect(fakeFetch).toHaveBeenCalledTimes(0);
});

test("findFreeSlots returns slots derived from the freeBusy response", async () => {
  // Mock fetch: token exchange, calendarList (B-11), then freeBusy.
  const calls: { url: string; init?: RequestInit }[] = [];
  const fakeFetch: FetchLike = async (url, init) => {
    const u = String(url);
    calls.push({ url: u, init });
    if (u === "https://oauth2.googleapis.com/token") {
      return jsonResponse({
        access_token: "ya29.fake",
        token_type: "Bearer",
        expires_in: 3599,
      });
    }
    if (u.startsWith("https://www.googleapis.com/calendar/v3/users/me/calendarList")) {
      // No items → listCalendarIds falls back to ["primary"].
      return jsonResponse({ items: [] });
    }
    if (u.startsWith("https://www.googleapis.com/calendar/v3/freeBusy")) {
      return jsonResponse({
        kind: "calendar#freeBusy",
        calendars: {
          primary: {
            busy: [
              {
                start: "2025-05-04T10:00:00.000Z",
                end: "2025-05-04T11:00:00.000Z",
              },
            ],
          },
        },
      });
    }
    throw new Error(`unexpected fetch URL: ${u}`);
  };

  const slots = await findFreeSlots(
    {
      durationMin: 30,
      window: {
        startISO: "2025-05-04T09:00:00.000Z",
        endISO: "2025-05-04T12:00:00.000Z",
      },
      tz: "America/Los_Angeles",
    },
    {
      loadCredentials: async () => FAKE_CREDS,
      fetch: fakeFetch,
    },
  );

  // Free: 09:00-10:00 and 11:00-12:00 → four 30-min slots.
  expect(slots).toEqual([
    { startISO: "2025-05-04T09:00:00.000Z", endISO: "2025-05-04T09:30:00.000Z" },
    { startISO: "2025-05-04T09:30:00.000Z", endISO: "2025-05-04T10:00:00.000Z" },
    { startISO: "2025-05-04T11:00:00.000Z", endISO: "2025-05-04T11:30:00.000Z" },
    { startISO: "2025-05-04T11:30:00.000Z", endISO: "2025-05-04T12:00:00.000Z" },
  ]);

  // Token + calendarList + freeBusy.
  expect(calls.length).toBe(3);
  expect(calls[0].url).toBe("https://oauth2.googleapis.com/token");
  const tokenBody = String(calls[0].init?.body ?? "");
  expect(tokenBody).toContain("grant_type=refresh_token");
  expect(tokenBody).toContain("refresh_token=");
  expect(tokenBody).toContain("client_id=");
  expect(calls[1].url).toContain("calendar/v3/users/me/calendarList");
  expect(calls[2].url).toContain("calendar/v3/freeBusy");
  const fbHeaders = calls[2].init?.headers as Record<string, string> | undefined;
  expect(fbHeaders?.authorization ?? fbHeaders?.Authorization).toBe(
    "Bearer ya29.fake",
  );
});

test("B-11: secondary calendar busy intervals block slots that primary alone would consider free", async () => {
  const calls: { url: string; init?: RequestInit }[] = [];
  const fakeFetch: FetchLike = async (url, init) => {
    const u = String(url);
    calls.push({ url: u, init });
    if (u === "https://oauth2.googleapis.com/token") {
      return jsonResponse({ access_token: "tok", expires_in: 3599 });
    }
    if (u.startsWith("https://www.googleapis.com/calendar/v3/users/me/calendarList")) {
      return jsonResponse({
        items: [
          { id: "primary", primary: true, selected: true, accessRole: "owner" },
          { id: "work@company.com", selected: true, accessRole: "reader" },
        ],
      });
    }
    if (u.startsWith("https://www.googleapis.com/calendar/v3/freeBusy")) {
      // Verify both calendars are queried (this is the key B-11 assertion).
      const reqBody = JSON.parse(String(init?.body ?? "{}")) as {
        items: Array<{ id: string }>;
      };
      const ids = reqBody.items.map((x) => x.id);
      expect(ids).toContain("primary");
      expect(ids).toContain("work@company.com");
      return jsonResponse({
        calendars: {
          primary: { busy: [] },
          "work@company.com": {
            busy: [
              { start: "2025-05-04T10:00:00.000Z", end: "2025-05-04T11:00:00.000Z" },
            ],
          },
        },
      });
    }
    throw new Error(`unexpected fetch URL: ${u}`);
  };
  const slots = await findFreeSlots(
    {
      durationMin: 30,
      window: {
        startISO: "2025-05-04T09:00:00.000Z",
        endISO: "2025-05-04T12:00:00.000Z",
      },
      tz: "UTC",
    },
    { loadCredentials: async () => FAKE_CREDS, fetch: fakeFetch },
  );
  // 10:00-11:00 should now be busy (from work@company.com), so the slot
  // 10:00-10:30 must NOT appear in the result.
  const startTimes = slots.map((s) => s.startISO);
  expect(startTimes).not.toContain("2025-05-04T10:00:00.000Z");
  expect(startTimes).not.toContain("2025-05-04T10:30:00.000Z");
  // Pre-block (09:00, 09:30) and post-block (11:00, 11:30) free slots remain.
  expect(startTimes).toContain("2025-05-04T09:00:00.000Z");
  expect(startTimes).toContain("2025-05-04T11:00:00.000Z");
});

test("findFreeSlots returns [] when the entire window is busy", async () => {
  const fakeFetch: FetchLike = async (url) => {
    const u = String(url);
    if (u === "https://oauth2.googleapis.com/token") {
      return jsonResponse({ access_token: "tok", expires_in: 3599 });
    }
    return jsonResponse({
      calendars: {
        primary: {
          busy: [
            { start: "2025-05-04T08:00:00.000Z", end: "2025-05-04T18:00:00.000Z" },
          ],
        },
      },
    });
  };
  const slots: Slot[] = await findFreeSlots(
    {
      durationMin: 30,
      window: {
        startISO: "2025-05-04T09:00:00.000Z",
        endISO: "2025-05-04T17:00:00.000Z",
      },
      tz: "UTC",
    },
    { loadCredentials: async () => FAKE_CREDS, fetch: fakeFetch },
  );
  expect(slots).toEqual([]);
});

test("findFreeSlots throws on token-exchange HTTP failure", async () => {
  const fakeFetch: FetchLike = async () =>
    jsonResponse({ error: "invalid_grant" }, { status: 400 });
  await expect(
    findFreeSlots(
      {
        durationMin: 30,
        window: {
          startISO: "2025-05-04T09:00:00.000Z",
          endISO: "2025-05-04T17:00:00.000Z",
        },
        tz: "UTC",
      },
      { loadCredentials: async () => FAKE_CREDS, fetch: fakeFetch },
    ),
  ).rejects.toThrow(/token exchange failed/);
});

test("findFreeSlots throws on freeBusy HTTP failure", async () => {
  const fakeFetch: FetchLike = async (url) => {
    const u = String(url);
    if (u === "https://oauth2.googleapis.com/token") {
      return jsonResponse({ access_token: "tok", expires_in: 3599 });
    }
    return jsonResponse({ error: "forbidden" }, { status: 403 });
  };
  await expect(
    findFreeSlots(
      {
        durationMin: 30,
        window: {
          startISO: "2025-05-04T09:00:00.000Z",
          endISO: "2025-05-04T17:00:00.000Z",
        },
        tz: "UTC",
      },
      { loadCredentials: async () => FAKE_CREDS, fetch: fakeFetch },
    ),
  ).rejects.toThrow(/freeBusy query failed/);
});

test("findFreeSlots validates inputs (duration > 0, ordered window)", async () => {
  const fakeFetch: FetchLike = async () => jsonResponse({});
  await expect(
    findFreeSlots(
      {
        durationMin: 0,
        window: {
          startISO: "2025-05-04T09:00:00.000Z",
          endISO: "2025-05-04T17:00:00.000Z",
        },
        tz: "UTC",
      },
      { loadCredentials: async () => FAKE_CREDS, fetch: fakeFetch },
    ),
  ).rejects.toThrow(/durationMin/);

  await expect(
    findFreeSlots(
      {
        durationMin: 30,
        window: {
          startISO: "2025-05-04T17:00:00.000Z",
          endISO: "2025-05-04T09:00:00.000Z",
        },
        tz: "UTC",
      },
      { loadCredentials: async () => FAKE_CREDS, fetch: fakeFetch },
    ),
  ).rejects.toThrow(/window/);
});
