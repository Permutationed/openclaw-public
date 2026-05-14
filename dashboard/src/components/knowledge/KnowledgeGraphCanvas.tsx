import * as React from "react";
import { cn } from "@/lib/utils";

export type GraphNode = {
  id: string;
  label: string;
  /** percent positions 0–100 */
  x: number;
  y: number;
  accent?: boolean;
};

export type GraphEdge = {
  id: string;
  /**
   * Anchor x / y in percent. `width` and `rotate` are kept for backward
   * compatibility with callers that still produce px+rotation edges; when
   * `x2`/`y2` percent endpoints are supplied they take precedence and the
   * edge becomes scale-invariant.
   */
  x: number;
  y: number;
  width?: number; // px (legacy)
  rotate?: number; // degrees (legacy)
  x2?: number;
  y2?: number;
};

export type KnowledgeGraphCanvasProps = {
  category: string;
  nodes: GraphNode[];
  edges: GraphEdge[];
  density?: number;
};

/**
 * Resolve an edge's second endpoint in percent. If the caller already
 * provided x2/y2 we use those; otherwise we derive them from the legacy
 * (width-px, rotate-deg) representation by measuring the rendered canvas
 * size at runtime so the connection still lands somewhere reasonable —
 * but this is best-effort. The preferred path is for callers to provide
 * percent endpoints directly.
 */
function resolveEndpoint(
  edge: GraphEdge,
  canvas: { width: number; height: number } | null,
): { x2: number; y2: number } {
  if (typeof edge.x2 === "number" && typeof edge.y2 === "number") {
    return { x2: edge.x2, y2: edge.y2 };
  }
  if (
    canvas &&
    canvas.width > 0 &&
    canvas.height > 0 &&
    typeof edge.width === "number"
  ) {
    const rad = ((edge.rotate ?? 0) * Math.PI) / 180;
    const dxPct = ((edge.width * Math.cos(rad)) / canvas.width) * 100;
    const dyPct = ((edge.width * Math.sin(rad)) / canvas.height) * 100;
    return { x2: edge.x + dxPct, y2: edge.y + dyPct };
  }
  // Last resort: project a short stub so the edge is still visible.
  return { x2: edge.x + 10, y2: edge.y };
}

export function KnowledgeGraphCanvas({
  category,
  nodes,
  edges,
  density = 0.43,
}: KnowledgeGraphCanvasProps) {
  const canvasRef = React.useRef<HTMLDivElement | null>(null);
  const [canvas, setCanvas] = React.useState<{
    width: number;
    height: number;
  } | null>(null);

  React.useEffect(() => {
    const el = canvasRef.current;
    if (!el) return;
    if (typeof ResizeObserver === "undefined") {
      const rect = el.getBoundingClientRect();
      setCanvas({ width: rect.width, height: rect.height });
      return;
    }
    const obs = new ResizeObserver((entries) => {
      const entry = entries[0];
      if (!entry) return;
      const { width, height } = entry.contentRect;
      setCanvas({ width, height });
    });
    obs.observe(el);
    return () => obs.disconnect();
  }, []);

  return (
    <div className="border-r-2 border-ink p-4 bg-surface-2 flex flex-col">
      <div className="font-mono text-[10px] uppercase tracking-wider text-ink-mute mb-1.5">
        connection map · category: {category}
      </div>
      <div
        ref={canvasRef}
        className="bg-surface border-2 border-ink h-90 relative shadow-brut flex-1 min-h-[360px]"
      >
        {nodes.length === 0 ? (
          <div className="absolute inset-0 flex items-center justify-center px-6 text-center font-mono text-xs text-ink-mute">
            No local knowledge graph nodes are available yet.
          </div>
        ) : (
          <>
            {/* SVG must share canvas pixel space with node sprites; pixel viewBox + ResizeObserver-measured size avoids non-uniform stretch. */}
            {canvas && canvas.width > 0 && canvas.height > 0 && (
              <svg
                className="absolute inset-0 w-full h-full pointer-events-none"
                viewBox={`0 0 ${canvas.width} ${canvas.height}`}
                aria-hidden="true"
              >
                {edges.map((e) => {
                  const { x2, y2 } = resolveEndpoint(e, canvas);
                  // Convert percent (0..100) endpoints to canvas pixels so
                  // edges align with the CSS-percent-positioned node sprites
                  // at every point along the line, not only at endpoints.
                  const x1px = (e.x * canvas.width) / 100;
                  const y1px = (e.y * canvas.height) / 100;
                  const x2px = (x2 * canvas.width) / 100;
                  const y2px = (y2 * canvas.height) / 100;
                  return (
                    <line
                      key={e.id}
                      x1={x1px}
                      y1={y1px}
                      x2={x2px}
                      y2={y2px}
                      stroke="currentColor"
                      strokeWidth={0.6}
                      vectorEffect="non-scaling-stroke"
                      className="text-ink"
                    />
                  );
                })}
              </svg>
            )}
            {nodes.map((n) => (
              <div
                key={n.id}
                className={cn(
                  "absolute font-mono text-[11px] font-bold px-3 py-1.5 border-2 border-ink shadow-brut-sm whitespace-nowrap",
                  "-translate-x-1/2 -translate-y-1/2",
                  n.accent ? "bg-accent text-accent-fg" : "bg-surface text-ink",
                )}
                style={{ left: `${n.x}%`, top: `${n.y}%` }}
              >
                {n.label}
              </div>
            ))}
          </>
        )}
      </div>
      <div className="flex gap-2 mt-2.5 font-mono text-[11px] text-ink-soft items-center">
        <span>nodes {nodes.length}</span>
        <span>·</span>
        <span>edges {edges.length}</span>
        <span>·</span>
        <span>density {density.toFixed(2)}</span>
      </div>
    </div>
  );
}
