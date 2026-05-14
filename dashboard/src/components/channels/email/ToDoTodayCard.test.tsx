import { test, expect, mock } from "bun:test";
import { render, fireEvent, act } from "@testing-library/react";
import { ToDoTodayCard } from "./ToDoTodayCard";
import type { TodoAction } from "@/lib/email/todo";

function makeAction(overrides: Partial<TodoAction> = {}): TodoAction {
  return {
    id: "lead-1",
    rank: 1,
    title: "Reply to Sarah (acme.vc) — interested in lead round",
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

function fourActions(): TodoAction[] {
  return [
    makeAction({ id: "a1", rank: 1, urgency: "urgent" }),
    makeAction({
      id: "a2",
      rank: 2,
      urgency: "today",
      suggestedAction: "send-times",
      title: "Reply to Carlos — schedule a call",
      toName: "Carlos Diaz",
      toEmail: "carlos@biotech.io",
    }),
    makeAction({
      id: "a3",
      rank: 3,
      urgency: "this-week",
      suggestedAction: "review-drafts",
      title: "Drafts ready for the school advisor thread",
      toName: "Prof. Park",
      toEmail: "park@stanford.edu",
    }),
    makeAction({
      id: "a4",
      rank: 4,
      urgency: "later",
      suggestedAction: "draft-reply",
      title: "Reply to recruiter ping",
      toName: "Janet Cho",
      toEmail: "janet@bigco.com",
    }),
  ];
}

test("ToDoTodayCard renders all 4 actions", () => {
  const onGenerateDraft = mock(async () => {});
  const { container } = render(
    <ToDoTodayCard
      actions={fourActions()}
      onGenerateDraft={onGenerateDraft}
    />,
  );
  const items = Array.from(container.querySelectorAll("[data-todo-action]"));
  expect(items.length).toBe(4);
});

test("ToDoTodayCard shows header 'TO DO TODAY' and a count pill matching length", () => {
  const onGenerateDraft = mock(async () => {});
  const { container } = render(
    <ToDoTodayCard
      actions={fourActions()}
      onGenerateDraft={onGenerateDraft}
    />,
  );
  expect(container.textContent).toContain("TO DO TODAY");
  // count pill includes the number of actions
  expect(container.textContent).toContain("4");
});

test("ToDoTodayCard renders rank, title, meta line, reasoning per action", () => {
  const onGenerateDraft = mock(async () => {});
  const action = makeAction({
    rank: 2,
    title: "My specific title",
    reasoning: "My specific reasoning paragraph.",
    toName: "Sarah Lee",
    toEmail: "sarah@acme.vc",
    fromAccount: "owner@astraea.example",
  });
  const { container } = render(
    <ToDoTodayCard actions={[action]} onGenerateDraft={onGenerateDraft} />,
  );
  const item = container.querySelector("[data-todo-action]") as HTMLElement;
  expect(item).toBeTruthy();
  // Rank pill: "02"
  expect(item.textContent).toContain("02");
  // Title
  expect(item.textContent).toContain("My specific title");
  // Meta line
  expect(item.textContent).toContain("Sarah Lee");
  expect(item.textContent).toContain("sarah@acme.vc");
  expect(item.textContent).toContain("owner@astraea.example");
  // Reasoning
  expect(item.textContent).toContain("My specific reasoning paragraph.");
});

test("ToDoTodayCard urgent pill uses err variant with text URGENT", () => {
  const onGenerateDraft = mock(async () => {});
  const { container } = render(
    <ToDoTodayCard
      actions={[makeAction({ urgency: "urgent" })]}
      onGenerateDraft={onGenerateDraft}
    />,
  );
  const item = container.querySelector("[data-todo-action]") as HTMLElement;
  const pill = item.querySelector(
    "[data-urgency-pill]",
  ) as HTMLSpanElement | null;
  expect(pill).toBeTruthy();
  expect(pill?.textContent).toContain("URGENT");
  expect(pill?.className).toContain("bg-err");
});

test("ToDoTodayCard today pill uses warn variant with text TODAY", () => {
  const onGenerateDraft = mock(async () => {});
  const { container } = render(
    <ToDoTodayCard
      actions={[makeAction({ urgency: "today" })]}
      onGenerateDraft={onGenerateDraft}
    />,
  );
  const pill = container.querySelector(
    "[data-urgency-pill]",
  ) as HTMLSpanElement;
  expect(pill.textContent).toContain("TODAY");
  expect(pill.className).toContain("bg-warn");
});

test("ToDoTodayCard this-week pill uses default variant with text THIS WEEK", () => {
  const onGenerateDraft = mock(async () => {});
  const { container } = render(
    <ToDoTodayCard
      actions={[makeAction({ urgency: "this-week" })]}
      onGenerateDraft={onGenerateDraft}
    />,
  );
  const pill = container.querySelector(
    "[data-urgency-pill]",
  ) as HTMLSpanElement;
  expect(pill.textContent).toContain("THIS WEEK");
  expect(pill.className).not.toContain("bg-err");
  expect(pill.className).not.toContain("bg-warn");
});

test("ToDoTodayCard 'Generate draft' button visible for draft-reply and click invokes onGenerateDraft with the action", async () => {
  const onGenerateDraft = mock(async () => {});
  const action = makeAction({ suggestedAction: "draft-reply" });
  const { container } = render(
    <ToDoTodayCard actions={[action]} onGenerateDraft={onGenerateDraft} />,
  );
  const buttons = Array.from(
    container.querySelectorAll("button"),
  ) as HTMLButtonElement[];
  const btn = buttons.find((b) => /generate draft/i.test(b.textContent ?? ""));
  expect(btn).toBeTruthy();
  await act(async () => {
    fireEvent.click(btn!);
  });
  expect(onGenerateDraft).toHaveBeenCalledTimes(1);
  expect((onGenerateDraft.mock.calls as unknown[][])[0]?.[0]).toBe(action);
});

test("ToDoTodayCard 'Send proposed times' button visible for send-times and click invokes onSendTimes", async () => {
  const onGenerateDraft = mock(async () => {});
  const onSendTimes = mock(async () => {});
  const action = makeAction({ suggestedAction: "send-times" });
  const { container } = render(
    <ToDoTodayCard
      actions={[action]}
      onGenerateDraft={onGenerateDraft}
      onSendTimes={onSendTimes}
    />,
  );
  const buttons = Array.from(
    container.querySelectorAll("button"),
  ) as HTMLButtonElement[];
  const btn = buttons.find((b) =>
    /send proposed times/i.test(b.textContent ?? ""),
  );
  expect(btn).toBeTruthy();
  await act(async () => {
    fireEvent.click(btn!);
  });
  expect(onSendTimes).toHaveBeenCalledTimes(1);
  expect((onSendTimes.mock.calls as unknown[][])[0]?.[0]).toBe(action);
});

test("ToDoTodayCard 'Review drafts' button visible for review-drafts and click invokes onReviewDrafts", () => {
  const onGenerateDraft = mock(async () => {});
  const onReviewDrafts = mock(() => {});
  const action = makeAction({ suggestedAction: "review-drafts" });
  const { container } = render(
    <ToDoTodayCard
      actions={[action]}
      onGenerateDraft={onGenerateDraft}
      onReviewDrafts={onReviewDrafts}
    />,
  );
  const buttons = Array.from(
    container.querySelectorAll("button"),
  ) as HTMLButtonElement[];
  const btn = buttons.find((b) => /review drafts/i.test(b.textContent ?? ""));
  expect(btn).toBeTruthy();
  fireEvent.click(btn!);
  expect(onReviewDrafts).toHaveBeenCalledTimes(1);
  expect((onReviewDrafts.mock.calls as unknown[][])[0]?.[0]).toBe(action);
});

test("ToDoTodayCard 'Open in Outlook' hidden when onOpenInOutlook is undefined", () => {
  const onGenerateDraft = mock(async () => {});
  const { container } = render(
    <ToDoTodayCard
      actions={[makeAction()]}
      onGenerateDraft={onGenerateDraft}
    />,
  );
  const buttons = Array.from(
    container.querySelectorAll("button"),
  ) as HTMLButtonElement[];
  const btn = buttons.find((b) => /open in outlook/i.test(b.textContent ?? ""));
  expect(btn).toBeUndefined();
});

test("ToDoTodayCard 'Open in Outlook' visible and clickable when onOpenInOutlook is provided", () => {
  const onGenerateDraft = mock(async () => {});
  const onOpenInOutlook = mock(() => {});
  const action = makeAction();
  const { container } = render(
    <ToDoTodayCard
      actions={[action]}
      onGenerateDraft={onGenerateDraft}
      onOpenInOutlook={onOpenInOutlook}
    />,
  );
  const buttons = Array.from(
    container.querySelectorAll("button"),
  ) as HTMLButtonElement[];
  const btn = buttons.find((b) => /open in outlook/i.test(b.textContent ?? ""));
  expect(btn).toBeTruthy();
  fireEvent.click(btn!);
  expect(onOpenInOutlook).toHaveBeenCalledTimes(1);
  expect((onOpenInOutlook.mock.calls as unknown[][])[0]?.[0]).toBe(action);
});

test("ToDoTodayCard loading state renders a placeholder", () => {
  const onGenerateDraft = mock(async () => {});
  const { container } = render(
    <ToDoTodayCard
      actions={[]}
      loading
      onGenerateDraft={onGenerateDraft}
    />,
  );
  expect(container.textContent?.toLowerCase()).toContain("loading");
  // No action rows during loading
  expect(container.querySelectorAll("[data-todo-action]").length).toBe(0);
});

test("ToDoTodayCard empty state renders the empty copy when no actions and not loading", () => {
  const onGenerateDraft = mock(async () => {});
  const { container } = render(
    <ToDoTodayCard actions={[]} onGenerateDraft={onGenerateDraft} />,
  );
  expect(container.textContent).toContain("No urgent actions");
});

test("ToDoTodayCard error state renders inside role=alert", () => {
  const onGenerateDraft = mock(async () => {});
  const { container } = render(
    <ToDoTodayCard
      actions={[]}
      error="todo aggregator died"
      onGenerateDraft={onGenerateDraft}
    />,
  );
  const alert = container.querySelector('[role="alert"]') as HTMLElement;
  expect(alert).toBeTruthy();
  expect(alert.textContent).toContain("todo aggregator died");
});
