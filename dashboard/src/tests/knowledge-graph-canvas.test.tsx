import { test, expect, describe } from "bun:test";
import { readFileSync } from "node:fs";
import { render, act } from "@testing-library/react";
import {
  KnowledgeGraphCanvas,
  type GraphEdge,
  type GraphNode,
} from "@/components/knowledge/KnowledgeGraphCanvas";

/** Pixel-based viewBox keyed off canvas.width/height so SVG edges share the same coord space as the CSS-percent node sprites. */
describe("KnowledgeGraphCanvas SVG edge geometry", () => {
  test("source guard: viewBox is pixel-based and preserveAspectRatio='none' is gone", () => {
    const src = readFileSync(
      new URL(
        "../components/knowledge/KnowledgeGraphCanvas.tsx",
        import.meta.url,
      ),
      "utf8",
    );
    expect(src).toMatch(/viewBox=\{`0 0 \$\{canvas\.width\} \$\{canvas\.height\}`\}/);
    // Strip comments before checking the buggy attr is gone — documenting
    // the prior bug in a comment must NOT trip the guard.
    const codeOnly = src
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/\{\/\*[\s\S]*?\*\/\}/g, "")
      .replace(/(^|[^:])\/\/[^\n]*/g, "$1");
    expect(codeOnly).not.toMatch(/preserveAspectRatio=["']none["']/);
    // Endpoints are converted from percent to pixels before render so node
    // and edge coordinates share one space.
    expect(src).toMatch(/canvas\.width.*\/\s*100/);
    expect(src).toMatch(/canvas\.height.*\/\s*100/);
  });

  test("once the canvas measures, edges render as <line> elements with non-zero pixel coords", async () => {
    // Stub ResizeObserver so the component immediately learns a 800×400 box
    // (a rectangle — non-square — which is precisely the case the old SVG
    // distorted).
    let triggerObserver: () => void = () => {};
    class FakeRO {
      private cb: ResizeObserverCallback;
      constructor(cb: ResizeObserverCallback) {
        this.cb = cb;
      }
      observe(target: Element) {
        triggerObserver = () => {
          this.cb(
            [
              {
                target,
                contentRect: { width: 800, height: 400 } as DOMRectReadOnly,
              } as ResizeObserverEntry,
            ],
            this as unknown as ResizeObserver,
          );
        };
      }
      unobserve() {}
      disconnect() {}
    }
    (globalThis as { ResizeObserver: typeof ResizeObserver }).ResizeObserver =
      FakeRO as unknown as typeof ResizeObserver;

    const nodes: GraphNode[] = [
      { id: "n1", label: "alpha", x: 10, y: 10 },
      { id: "n2", label: "beta", x: 80, y: 80 },
    ];
    const edges: GraphEdge[] = [
      { id: "e1", x: 10, y: 10, x2: 80, y2: 80 },
    ];

    const { container } = render(
      <KnowledgeGraphCanvas category="test" nodes={nodes} edges={edges} />,
    );

    // No svg before measurement.
    expect(container.querySelector("svg")).toBeNull();

    await act(async () => {
      triggerObserver();
    });

    const svg = container.querySelector("svg");
    expect(svg).not.toBeNull();
    expect(svg?.getAttribute("viewBox")).toBe("0 0 800 400");
    expect(svg?.hasAttribute("preserveAspectRatio")).toBe(false);

    const line = svg?.querySelector("line");
    expect(line).not.toBeNull();
    // The (10,10)→(80,80) PERCENT endpoints map to (80,40)→(640,320) PIXELS
    // on an 800×400 canvas. This is the exact transform the old code skipped.
    expect(Number(line!.getAttribute("x1"))).toBeCloseTo(80, 5);
    expect(Number(line!.getAttribute("y1"))).toBeCloseTo(40, 5);
    expect(Number(line!.getAttribute("x2"))).toBeCloseTo(640, 5);
    expect(Number(line!.getAttribute("y2"))).toBeCloseTo(320, 5);
  });
});
