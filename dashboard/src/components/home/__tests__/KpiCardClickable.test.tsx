import { describe, expect, it } from "vitest";
import "@testing-library/jest-dom/vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import { KpiCardClickable } from "@/components/ui/KpiCardClickable";
import type { ClickableKpi } from "@/lib/dashboard/kpi-modes";

const kpi: ClickableKpi = {
  id: "test",
  modes: [
    { mode: "A", label: "metric", value: "1", delta: "first", trend: "up" },
    { mode: "B", label: "metric", value: "2", delta: "second", trend: "down" },
    { mode: "C", label: "metric", value: "3", delta: "third", trend: "flat" },
  ],
};

describe("KpiCardClickable", () => {
  it("renders the first mode by default", () => {
    render(<KpiCardClickable kpi={kpi} />);
    expect(screen.getByText("1")).toBeInTheDocument();
    expect(screen.getByText("A")).toBeInTheDocument();
  });

  it("cycles to the next mode on click", () => {
    render(<KpiCardClickable kpi={kpi} />);
    fireEvent.click(screen.getByRole("button", { name: /metric/i }));
    expect(screen.getByText("2")).toBeInTheDocument();
    expect(screen.getByText("B")).toBeInTheDocument();
  });

  it("wraps from the last mode back to the first", () => {
    render(<KpiCardClickable kpi={kpi} />);
    const btn = screen.getByRole("button", { name: /metric/i });
    fireEvent.click(btn);
    fireEvent.click(btn);
    fireEvent.click(btn);
    expect(screen.getByText("1")).toBeInTheDocument();
  });

  it("renders a dot for each mode and marks the current one", () => {
    render(<KpiCardClickable kpi={kpi} />);
    const dots = screen.getAllByTestId("kpi-dot");
    expect(dots).toHaveLength(3);
    expect(dots[0]).toHaveAttribute("data-on", "true");
    expect(dots[1]).toHaveAttribute("data-on", "false");
  });

  it("renders a navigation link when href is provided", () => {
    render(<KpiCardClickable kpi={{ ...kpi, href: "/email" }} />);
    expect(screen.getByRole("link", { name: /metric/i })).toHaveAttribute(
      "href",
      "/email",
    );
  });
});
