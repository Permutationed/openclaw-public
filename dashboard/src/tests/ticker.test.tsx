import { test, expect } from "bun:test";
import { render } from "@testing-library/react";
import { Ticker } from "../components/shell/Ticker";

test("Ticker renders all items inside scrolling track", () => {
  const items = [
    { time: "10:00", text: "first event" },
    { time: "10:05", text: "second event" },
    { time: "10:10", text: "third" },
  ];
  const { container, getAllByText } = render(<Ticker items={items} />);
  // Ticker renders items twice (the second copy is aria-hidden) so the
  // marquee animation loops seamlessly. Use getAllByText so finding two
  // matches doesn't trip the unique-element assertion.
  expect(getAllByText(/first event/).length).toBeGreaterThanOrEqual(1);
  expect(getAllByText(/second event/).length).toBeGreaterThanOrEqual(1);
  expect(getAllByText(/third/).length).toBeGreaterThanOrEqual(1);

  const root = container.firstElementChild as HTMLElement;
  expect(root.className).toContain("bg-accent");
  expect(root.className).toContain("border-b-2");
  expect(root.className).toContain("border-ink");
  expect(root.className).toContain("font-mono");
});

test("Ticker track uses brut-scroll animation", () => {
  const { container } = render(
    <Ticker items={[{ time: "1", text: "x" }]} />,
  );
  const track = container.querySelector("[data-ticker-track]") as HTMLElement;
  expect(track).toBeTruthy();
  expect(track.className).toContain("animate-brut-scroll");
});

test("Ticker handles empty list gracefully", () => {
  const { container } = render(<Ticker items={[]} />);
  expect(container.firstElementChild).toBeTruthy();
});
