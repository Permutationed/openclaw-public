import { describe, expect, it, vi } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import { CommandBar } from "@/components/home/CommandBar";

vi.mock("@/components/ChatPanel", () => ({ ChatPanel: () => <div data-testid="chat-panel-stub" /> }));

describe("CommandBar", () => {
  it("renders 4 engine chips with claude active by default", () => {
    // Default changed from "conductor" to "claude" when chips were wired
    // to actual brain routing — claude is the only chip that natively
    // maps to a working backend (Bedrock); conductor/codex chips route
    // through Claude too but their tooltip explains they're Phase 2.
    render(<CommandBar />);
    const chips = screen.getAllByTestId("engine-chip");
    expect(chips.map((c) => c.textContent?.toLowerCase())).toEqual([
      "conductor", "codex", "claude", "qwen",
    ]);
    // claude is index 2.
    expect(chips[2]).toHaveAttribute("data-active", "true");
  });

  it("changes the active chip on click", () => {
    render(<CommandBar />);
    fireEvent.click(screen.getByText("codex"));
    const chips = screen.getAllByTestId("engine-chip");
    // codex is index 1.
    expect(chips[2]).toHaveAttribute("data-active", "false"); // claude no longer active
    expect(chips[1]).toHaveAttribute("data-active", "true");  // codex now active
  });
});
