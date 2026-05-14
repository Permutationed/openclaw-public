import { test, expect, mock, spyOn } from "bun:test";
import { render, fireEvent } from "@testing-library/react";
import type { KGGraph, KGNode } from "@/lib/types";

// Mock next/dynamic so the lazy-loaded ForceGraph2D resolves synchronously
// to a simple stub instead of triggering canvas setup in jsdom.
mock.module("next/dynamic", () => ({
  default: (_loader: () => Promise<unknown>) => {
    return function MockForceGraph(props: {
      onNodeClick?: (node: KGNode) => void;
    }) {
      return (
        <div data-testid="forcegraph-mock">
          <button
            data-testid="forcegraph-click-n1"
            onClick={() =>
              props.onNodeClick?.({ id: "n1", label: "Node 1", episodes: 1 })
            }
          >
            click n1
          </button>
        </div>
      );
    };
  },
}));

// Import AFTER mocking so the module sees the mock.
const { GraphView } = await import("../GraphView");

const emptyGraph: KGGraph = { nodes: [], edges: [] };

const twoNodeGraph: KGGraph = {
  nodes: [
    { id: "n1", label: "Node 1", episodes: 1 },
    { id: "n2", label: "Node 2", episodes: 3 },
  ],
  edges: [{ source: "n1", target: "n2", label: "relates_to", weight: 1 }],
};

test("empty graph renders the placeholder text", () => {
  const { container } = render(<GraphView data={emptyGraph} />);
  expect(container.textContent).toContain(
    "No episodes yet — interact with the orchestrator to seed the graph.",
  );
});

test("non-empty graph renders the mocked forcegraph div", () => {
  const { getByTestId } = render(<GraphView data={twoNodeGraph} />);
  expect(getByTestId("forcegraph-mock")).toBeTruthy();
});

test("onNodeClick fires with the correct node when the mock button is clicked", () => {
  const spy = mock(() => {});
  const { getByTestId } = render(
    <GraphView data={twoNodeGraph} onNodeClick={spy} />,
  );
  fireEvent.click(getByTestId("forcegraph-click-n1"));
  expect(spy).toHaveBeenCalledTimes(1);
  expect(spy).toHaveBeenCalledWith({ id: "n1", label: "Node 1", episodes: 1 });
});
