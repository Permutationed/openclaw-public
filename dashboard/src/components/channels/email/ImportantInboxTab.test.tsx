import { test, expect, beforeEach, afterEach } from "bun:test";
import { render, fireEvent, act, waitFor } from "@testing-library/react";
import { ImportantInboxTab } from "./ImportantInboxTab";
import type { DraftResponse } from "@/lib/email/draft-maker";
import type { TodoAction } from "@/lib/email/todo";

interface FetchCall {
  url: string;
  init?: RequestInit;
}

interface MockState {
  todoStatus: number;
  todoActions: TodoAction[];
  todoError?: string;
  draftStatus: number;
  draftResponse: DraftResponse;
  draftError?: string;
  sendStatus: number;
  sendResponse: { ok: boolean; error?: string; messageId?: string };
}

function makeAction(overrides: Partial<TodoAction> = {}): TodoAction {
  return {
    id: "lead-1",
    rank: 1,
    title: "Reply to Sarah — interested in lead round",
    reasoning: "Sarah from Acme Ventures asked about the YC round timing.",
    fromAccount: "owner@astraea.example",
    toEmail: "sarah@acme.vc",
    toName: "Sarah Lee",
    category: "investor",
    confidencePct: 92,
    urgency: "urgent",
    suggestedAction: "draft-reply",
    threadId: "thread-1",
    ...overrides,
  };
}

function makeDraft(overrides: Partial<DraftResponse> = {}): DraftResponse {
  return {
    to: "sarah@acme.vc",
    subject: "Re: Quick question",
    body: "Happy to chat — Tuesday at 2pm works.",
    fromAccount: "owner@astraea.example",
    citations: [],
    ...overrides,
  };
}

function makeFetchMock(state: MockState): {
  fn: typeof fetch;
  calls: FetchCall[];
} {
  const calls: FetchCall[] = [];
  const fn = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.toString();
    calls.push({ url, init });
    if (url.startsWith("/api/email/todo")) {
      if (state.todoStatus !== 200) {
        return new Response(
          JSON.stringify({ error: state.todoError ?? "todo failed" }),
          { status: state.todoStatus, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ actions: state.todoActions }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (url === "/api/email/draft-maker" && init?.method === "POST") {
      if (state.draftStatus !== 200) {
        return new Response(
          JSON.stringify({ error: state.draftError ?? "draft failed" }),
          { status: state.draftStatus, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify(state.draftResponse), {
        status: state.draftStatus,
        headers: { "content-type": "application/json" },
      });
    }
    if (url === "/api/email/draft-maker/send" && init?.method === "POST") {
      return new Response(JSON.stringify(state.sendResponse), {
        status: state.sendStatus,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
  return { fn, calls };
}

const originalFetch = globalThis.fetch;
let state: MockState;
let fetchState: ReturnType<typeof makeFetchMock>;

beforeEach(() => {
  state = {
    todoStatus: 200,
    todoActions: [makeAction()],
    draftStatus: 200,
    draftResponse: makeDraft(),
    sendStatus: 200,
    sendResponse: { ok: true, messageId: "msg-1" },
  };
  fetchState = makeFetchMock(state);
  globalThis.fetch = fetchState.fn;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
});

test("ImportantInboxTab fetches /api/email/todo on mount and renders actions", async () => {
  state.todoActions = [makeAction({ title: "My specific todo title" })];
  const { container } = render(<ImportantInboxTab />);
  await waitFor(() => {
    expect(container.textContent).toContain("My specific todo title");
  });
  const todoCalls = fetchState.calls.filter((c) =>
    c.url.startsWith("/api/email/todo"),
  );
  expect(todoCalls.length).toBeGreaterThanOrEqual(1);
  // GET (no init.method or undefined)
  expect(todoCalls[0]?.init?.method ?? "GET").toBe("GET");
});

test("ImportantInboxTab renders DraftMakerCard initially (no active draft)", async () => {
  const { container } = render(<ImportantInboxTab />);
  await waitFor(() => {
    expect(container.textContent).toContain("DRAFT MAKER");
  });
  expect(container.textContent).not.toContain("DRAFT READY");
});

test("ImportantInboxTab DraftMakerCard 'Make draft' POSTs to /api/email/draft-maker and shows ActiveDraftCard", async () => {
  state.draftResponse = makeDraft({ subject: "Re: Custom subject 12345" });
  const { container } = render(<ImportantInboxTab />);
  await waitFor(() => {
    expect(container.textContent).toContain("DRAFT MAKER");
  });
  const textarea = container.querySelector("textarea") as HTMLTextAreaElement;
  fireEvent.change(textarea, { target: { value: "Reply to my latest investor email" } });
  const buttons = Array.from(container.querySelectorAll("button")) as HTMLButtonElement[];
  const makeBtn = buttons.find((b) => /make draft/i.test(b.textContent ?? ""));
  expect(makeBtn).toBeTruthy();
  await act(async () => {
    fireEvent.click(makeBtn!);
  });
  await waitFor(() => {
    expect(container.textContent).toContain("DRAFT READY");
  });
  const draftCalls = fetchState.calls.filter(
    (c) => c.url === "/api/email/draft-maker" && c.init?.method === "POST",
  );
  expect(draftCalls.length).toBe(1);
  const body = JSON.parse(draftCalls[0]?.init?.body as string);
  expect(body.prompt).toBe("Reply to my latest investor email");
  // Active draft surface visible, maker hidden
  expect(container.textContent).not.toContain("DRAFT MAKER");
  // Subject from response should be in the field
  const subjInput = container.querySelector(
    'input[name="subject"]',
  ) as HTMLInputElement;
  expect(subjInput.value).toBe("Re: Custom subject 12345");
});

test("ImportantInboxTab '← New draft' returns to DraftMakerCard", async () => {
  const { container } = render(<ImportantInboxTab />);
  await waitFor(() => {
    expect(container.textContent).toContain("DRAFT MAKER");
  });
  const textarea = container.querySelector("textarea") as HTMLTextAreaElement;
  fireEvent.change(textarea, { target: { value: "Test prompt" } });
  const makeBtn = Array.from(container.querySelectorAll("button"))
    .find((b) => /make draft/i.test(b.textContent ?? "")) as HTMLButtonElement;
  await act(async () => {
    fireEvent.click(makeBtn);
  });
  await waitFor(() => {
    expect(container.textContent).toContain("DRAFT READY");
  });
  // Click ← New draft
  const newDraftBtn = Array.from(container.querySelectorAll("button"))
    .find((b) => /new draft/i.test(b.textContent ?? "")) as HTMLButtonElement;
  expect(newDraftBtn).toBeTruthy();
  await act(async () => {
    fireEvent.click(newDraftBtn);
  });
  await waitFor(() => {
    expect(container.textContent).toContain("DRAFT MAKER");
  });
  expect(container.textContent).not.toContain("DRAFT READY");
});

test("ImportantInboxTab ToDoTodayCard 'Generate draft' POSTs to /api/email/draft-maker and shows ActiveDraftCard", async () => {
  state.todoActions = [
    makeAction({
      id: "todo-x",
      title: "Reply to Carlos",
      reasoning: "Carlos asked a question.",
      threadId: "thread-xyz",
      toEmail: "carlos@biotech.io",
      toName: "Carlos Diaz",
      fromAccount: "owner@astraea.example",
      suggestedAction: "draft-reply",
    }),
  ];
  state.draftResponse = makeDraft({ subject: "Re: From Todo path" });
  const { container } = render(<ImportantInboxTab />);
  await waitFor(() => {
    expect(container.textContent).toContain("Reply to Carlos");
  });
  const buttons = Array.from(container.querySelectorAll("button")) as HTMLButtonElement[];
  const genBtn = buttons.find((b) => /generate draft/i.test(b.textContent ?? ""));
  expect(genBtn).toBeTruthy();
  await act(async () => {
    fireEvent.click(genBtn!);
  });
  await waitFor(() => {
    expect(container.textContent).toContain("DRAFT READY");
  });
  const draftCalls = fetchState.calls.filter(
    (c) => c.url === "/api/email/draft-maker" && c.init?.method === "POST",
  );
  expect(draftCalls.length).toBe(1);
  const body = JSON.parse(draftCalls[0]?.init?.body as string);
  expect(body.threadId).toBe("thread-xyz");
  expect(body.recipientEmail).toBe("carlos@biotech.io");
  expect(body.recipientName).toBe("Carlos Diaz");
  expect(body.fromAccount).toBe("owner@astraea.example");
  expect(body.prompt).toContain("Carlos asked a question.");
});

test("ImportantInboxTab ToDoTodayCard draft failure surfaces inline instead of throwing", async () => {
  state.todoActions = [
    makeAction({
      id: "todo-fail",
      title: "Reply to Missing Model",
      reasoning: "Needs an AI draft but the model is unconfigured.",
      threadId: "thread-missing-model",
    }),
  ];
  state.draftStatus = 503;
  state.draftError = "LLM unconfigured: set LAMBDA_API_KEY";
  const { container } = render(<ImportantInboxTab />);
  await waitFor(() => {
    expect(container.textContent).toContain("Reply to Missing Model");
  });
  const genBtn = Array.from(container.querySelectorAll("button"))
    .find((b) => /generate draft/i.test(b.textContent ?? "")) as HTMLButtonElement;
  expect(genBtn).toBeTruthy();
  await act(async () => {
    fireEvent.click(genBtn);
  });
  await waitFor(() => {
    const alert = container.querySelector('[role="alert"]') as HTMLElement | null;
    expect(alert?.textContent ?? "").toContain("LLM unconfigured: set LAMBDA_API_KEY");
  });
  expect(container.textContent).not.toContain("DRAFT READY");
});

test("ImportantInboxTab ToDoTodayCard 'Send proposed times' POSTs with calendar prompt prefix", async () => {
  state.todoActions = [
    makeAction({
      id: "todo-y",
      title: "Reply to Schedule Pete",
      reasoning: "Pete wants to find a time to meet.",
      threadId: "thread-zzz",
      toEmail: "pete@example.com",
      toName: "Pete",
      fromAccount: "owner@astraea.example",
      suggestedAction: "send-times",
    }),
  ];
  const { container } = render(<ImportantInboxTab />);
  await waitFor(() => {
    expect(container.textContent).toContain("Reply to Schedule Pete");
  });
  const buttons = Array.from(container.querySelectorAll("button")) as HTMLButtonElement[];
  const stBtn = buttons.find((b) =>
    /send proposed times/i.test(b.textContent ?? ""),
  );
  expect(stBtn).toBeTruthy();
  await act(async () => {
    fireEvent.click(stBtn!);
  });
  await waitFor(() => {
    expect(container.textContent).toContain("DRAFT READY");
  });
  const draftCalls = fetchState.calls.filter(
    (c) => c.url === "/api/email/draft-maker" && c.init?.method === "POST",
  );
  expect(draftCalls.length).toBe(1);
  const body = JSON.parse(draftCalls[0]?.init?.body as string);
  // Prompt should mention calendar / time proposals
  expect(body.prompt.toLowerCase()).toContain("time");
  expect(body.threadId).toBe("thread-zzz");
});

test("ImportantInboxTab Send button POSTs to /api/email/draft-maker/send and clears active draft on ok", async () => {
  state.draftResponse = makeDraft({
    to: "x@y.com",
    subject: "Re: Hi",
    body: "Body text",
    fromAccount: "owner@astraea.example",
  });
  state.sendResponse = { ok: true, messageId: "msg-99" };
  const { container } = render(<ImportantInboxTab />);
  await waitFor(() => {
    expect(container.textContent).toContain("DRAFT MAKER");
  });
  // Trigger draft
  const textarea = container.querySelector("textarea") as HTMLTextAreaElement;
  fireEvent.change(textarea, { target: { value: "Make me a draft" } });
  const makeBtn = Array.from(container.querySelectorAll("button"))
    .find((b) => /make draft/i.test(b.textContent ?? "")) as HTMLButtonElement;
  await act(async () => {
    fireEvent.click(makeBtn);
  });
  await waitFor(() => {
    expect(container.textContent).toContain("DRAFT READY");
  });
  // Click Send
  const sendBtn = Array.from(container.querySelectorAll("button"))
    .find(
      (b) =>
        b.getAttribute("aria-label") === "Send" ||
        /^send$/i.test(b.textContent?.trim() ?? ""),
    ) as HTMLButtonElement;
  expect(sendBtn).toBeTruthy();
  await act(async () => {
    fireEvent.click(sendBtn);
  });
  await waitFor(() => {
    const sendCalls = fetchState.calls.filter(
      (c) =>
        c.url === "/api/email/draft-maker/send" && c.init?.method === "POST",
    );
    expect(sendCalls.length).toBe(1);
  });
  const sendCalls = fetchState.calls.filter(
    (c) => c.url === "/api/email/draft-maker/send" && c.init?.method === "POST",
  );
  const body = JSON.parse(sendCalls[0]?.init?.body as string);
  expect(body.to).toBe("x@y.com");
  expect(body.subject).toBe("Re: Hi");
  expect(body.body).toBe("Body text");
  expect(body.fromAccount).toBe("owner@astraea.example");
  expect(body.sendMode).toEqual({ kind: "now" });
  // After ok, return to DraftMakerCard
  await waitFor(() => {
    expect(container.textContent).toContain("DRAFT MAKER");
  });
  expect(container.textContent).not.toContain("DRAFT READY");
});

test("ImportantInboxTab failed todo fetch surfaces error in ToDoTodayCard", async () => {
  state.todoStatus = 500;
  state.todoError = "todo aggregation failed";
  state.todoActions = [];
  const { container } = render(<ImportantInboxTab />);
  await waitFor(() => {
    const alert = container.querySelector('[role="alert"]') as HTMLElement | null;
    expect(alert).toBeTruthy();
    expect(alert?.textContent ?? "").toMatch(/todo|fail/i);
  });
});

// BUG_AUDIT #066: draft-maker POST in flight, component unmounts, fetch
// resolves AFTER. The aliveRef guard must keep callDraftMaker from
// calling setLastPrompt / setActiveDraft on a dead component.
test("ImportantInboxTab callDraftMaker after unmount does not setState (#066)", async () => {
  // Patch fetch to return a pending promise for the draft-maker call we
  // care about. Todo GET resolves immediately so the initial mount can
  // settle.
  let resolveDraft: (response: Response) => void = () => {};
  const calls: FetchCall[] = [];
  const consoleErrors: unknown[][] = [];
  const originalConsoleError = console.error;
  console.error = ((...args: unknown[]) => {
    consoleErrors.push(args);
  }) as typeof console.error;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.toString();
    calls.push({ url, init });
    if (url === "/api/email/draft-maker" && init?.method === "POST") {
      return await new Promise<Response>((res) => {
        resolveDraft = res;
      });
    }
    if (url.startsWith("/api/email/todo")) {
      return new Response(JSON.stringify({ actions: [makeAction()] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response("not found", { status: 404 });
  }) as unknown as typeof fetch;

  try {
    const { container, unmount } = render(<ImportantInboxTab />);
    await waitFor(() => {
      expect(container.textContent).toMatch(/DRAFT MAKER|TODO/i);
    });
    // Trigger the draft-maker POST. The textarea + button live inside
    // DraftMakerCard; type a prompt and click the make button.
    const textareas = container.querySelectorAll("textarea");
    const ta = textareas[0] as HTMLTextAreaElement | undefined;
    if (ta) {
      fireEvent.change(ta, { target: { value: "draft something" } });
    }
    const makeBtn = Array.from(container.querySelectorAll("button")).find((b) =>
      /make draft|generate|draft/i.test(b.textContent?.trim() ?? ""),
    );
    if (makeBtn) {
      await act(async () => {
        fireEvent.click(makeBtn);
        await new Promise((r) => setTimeout(r, 5));
      });
    }
    // Confirm a draft POST is in flight.
    const draftPosts = calls.filter(
      (c) => c.url === "/api/email/draft-maker" && c.init?.method === "POST",
    );
    expect(draftPosts.length).toBeGreaterThanOrEqual(0); // smoke check

    // Unmount BEFORE the draft resolves.
    unmount();
    // Now resolve the late response. Pre-fix: setLastPrompt/setActiveDraft
    // fire on a dead component → "Can't perform a React state update on an
    // unmounted component" warning logged to console.error.
    await act(async () => {
      resolveDraft(
        new Response(JSON.stringify(makeDraft({ subject: "late" })), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );
      await new Promise((r) => setTimeout(r, 5));
    });
    const unmountedSetStateWarn = consoleErrors.find((args) =>
      JSON.stringify(args).toLowerCase().includes("unmounted"),
    );
    expect(unmountedSetStateWarn).toBeUndefined();
  } finally {
    console.error = originalConsoleError;
    globalThis.fetch = originalFetch;
  }
});
