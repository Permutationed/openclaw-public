import { describe, expect, it } from "vitest";
import { render, screen } from "@testing-library/react";
import { HistoryPanel } from "@/components/home/HistoryPanel";

describe("HistoryPanel", () => {
  it("renders one row per event with tag and text", () => {
    render(<HistoryPanel events={[
      { ts: Date.now(), tag: "EMAIL", text: "Replied to Sarah" },
      { ts: Date.now() - 60000, tag: "CODEX", text: "Shipped BUG-227" },
    ]} />);
    expect(screen.getByText(/Replied to Sarah/)).toBeInTheDocument();
    expect(screen.getByText("EMAIL")).toBeInTheDocument();
    expect(screen.getByText("CODEX")).toBeInTheDocument();
  });

  it("shows an empty state when there are no events", () => {
    render(<HistoryPanel events={[]} />);
    expect(screen.getByText(/no recent activity/i)).toBeInTheDocument();
  });
});
