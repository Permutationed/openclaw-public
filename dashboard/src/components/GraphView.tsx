"use client";
import * as React from "react";
import dynamic from "next/dynamic";
import type { KGGraph, KGNode, KGEdge } from "@/lib/types";

// Lazy-load force graph to avoid SSR canvas errors.
// E1-22: cast through `as unknown as ComponentType<ForceGraphProps>` because
// the upstream types from react-force-graph-2d don't combine cleanly with
// next/dynamic's import shape. If this library renames or drops methods like
// zoomToFit/d3ReheatSimulation we need to update GraphRef + ForceGraphProps
// manually — TS won't catch the mismatch.
const ForceGraph2D = dynamic(
  () => import("react-force-graph-2d").then((m) => m.default),
  { ssr: false },
) as unknown as React.ComponentType<ForceGraphProps>;

interface ForceGraphProps {
  ref?: React.Ref<unknown>;
  graphData: { nodes: GraphNode[]; links: GraphLink[] };
  nodeId?: string;
  nodeLabel?: string | ((n: GraphNode) => string);
  nodeVal?: number | ((n: GraphNode) => number);
  nodeColor?: string | ((n: GraphNode) => string);
  linkColor?: string | ((l: GraphLink) => string);
  linkWidth?: number | ((l: GraphLink) => number);
  backgroundColor?: string;
  width?: number;
  height?: number;
  cooldownTicks?: number;
  onNodeClick?: (n: GraphNode) => void;
  nodeCanvasObjectMode?: () => "after" | "replace" | "before";
  nodeCanvasObject?: (
    n: GraphNode,
    ctx: CanvasRenderingContext2D,
    globalScale: number,
  ) => void;
  onEngineStop?: () => void;
}

interface GraphNode extends KGNode {
  x?: number;
  y?: number;
  vx?: number;
  vy?: number;
}

interface GraphLink extends Omit<KGEdge, "source" | "target"> {
  source: string | GraphNode;
  target: string | GraphNode;
}

interface GraphRef {
  zoomToFit: (ms?: number, padding?: number) => void;
  d3ReheatSimulation?: () => void;
}

export interface GraphViewProps {
  data: KGGraph;
  onNodeClick?: (node: KGNode) => void;
  selectedId?: string;
  highlightIds?: string[];
}

export function GraphView({
  data,
  onNodeClick,
  selectedId,
  highlightIds,
}: GraphViewProps) {
  const containerRef = React.useRef<HTMLDivElement | null>(null);
  const fgRef = React.useRef<GraphRef | null>(null);
  const [size, setSize] = React.useState({ w: 800, h: 600 });

  React.useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const ro = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const { width, height } = entry.contentRect;
        setSize({ w: Math.max(200, width), h: Math.max(200, height) });
      }
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // Reuse node/link object identity by id across re-renders so the d3 force
  // simulation doesn't restart from scratch whenever the data prop changes
  // (filters, polled refresh). Without this the layout "explodes" on every
  // change and never settles.
  const nodeCacheRef = React.useRef<Map<string, GraphNode>>(new Map());
  const linkCacheRef = React.useRef<Map<string, GraphLink>>(new Map());
  const graphData = React.useMemo(() => {
    const nextNodeCache = new Map<string, GraphNode>();
    const nodes = data.nodes.map((n) => {
      const prev = nodeCacheRef.current.get(n.id);
      // Reuse the prior object (preserving d3-mutated x/y/vx/vy) if shape
      // hasn't changed; copy in any new shape fields shallowly.
      const next = prev ? Object.assign(prev, n) : ({ ...n } as GraphNode);
      nextNodeCache.set(n.id, next);
      return next;
    });
    nodeCacheRef.current = nextNodeCache;

    const nextLinkCache = new Map<string, GraphLink>();
    // E1-21: include edge index so parallel/multi-edges with the same
    // source|target|label aren't collapsed to one link by the cache.
    const seenKeyCounts = new Map<string, number>();
    const links = data.edges.map((e) => {
      const sId = typeof e.source === "string" ? e.source : "";
      const tId = typeof e.target === "string" ? e.target : "";
      const baseKey = `${sId}|${tId}|${e.label ?? ""}`;
      const idx = seenKeyCounts.get(baseKey) ?? 0;
      seenKeyCounts.set(baseKey, idx + 1);
      const key = idx === 0 ? baseKey : `${baseKey}|${idx}`;
      const prev = linkCacheRef.current.get(key);
      const next = prev ? Object.assign(prev, e) : ({ ...e } as GraphLink);
      nextLinkCache.set(key, next);
      return next;
    });
    linkCacheRef.current = nextLinkCache;

    return { nodes, links };
  }, [data]);

  const highlightSet = React.useMemo(
    () => new Set(highlightIds ?? []),
    [highlightIds],
  );

  const handleNodeClick = React.useCallback(
    (n: GraphNode) => {
      onNodeClick?.(n as KGNode);
    },
    [onNodeClick],
  );

  // E1-20: only zoom-fit once per data identity. Subsequent engine settles
  // (e.g. after the user drags a node) should not jerk the camera back.
  const fitOnceRef = React.useRef<KGGraph | null>(null);
  React.useEffect(() => {
    fitOnceRef.current = null;
  }, [data]);
  const handleEngineStop = React.useCallback(() => {
    if (fitOnceRef.current === data) return;
    fitOnceRef.current = data;
    fgRef.current?.zoomToFit(400, 60);
  }, [data]);

  const nodeVal = React.useCallback((n: GraphNode) => {
    const e = n.episodes ?? 1;
    return Math.max(1, Math.min(20, Math.sqrt(e) * 2));
  }, []);

  const nodeColor = React.useCallback((n: GraphNode) => {
    if (n.id === selectedId) return "#34d399"; // emerald-400
    if (highlightSet.has(n.id)) return "#a7f3d0"; // emerald-200
    if (n.group === "actor") return "#f59e0b"; // amber for actors
    if (n.group === "session") return "#60a5fa"; // blue for sessions
    return "#10b981"; // emerald-500
  }, [selectedId, highlightSet]);

  const nodeCanvasObjectMode = React.useCallback(() => "after" as const, []);

  const nodeCanvasObject = React.useCallback(
    (n: GraphNode, ctx: CanvasRenderingContext2D, globalScale: number) => {
      // Halo for selected
      if (n.id === selectedId && typeof n.x === "number" && typeof n.y === "number") {
        const r = nodeVal(n) + 4;
        ctx.beginPath();
        ctx.arc(n.x, n.y, r, 0, 2 * Math.PI);
        ctx.strokeStyle = "rgba(52, 211, 153, 0.8)";
        ctx.lineWidth = 2 / globalScale;
        ctx.stroke();
      }
      // Highlight ring
      if (
        highlightSet.has(n.id) &&
        n.id !== selectedId &&
        typeof n.x === "number" &&
        typeof n.y === "number"
      ) {
        const r = nodeVal(n) + 3;
        ctx.beginPath();
        ctx.arc(n.x, n.y, r, 0, 2 * Math.PI);
        ctx.strokeStyle = "rgba(167, 243, 208, 0.6)";
        ctx.lineWidth = 1.5 / globalScale;
        ctx.stroke();
      }
      // Label when zoomed in
      if (globalScale > 1.5 && typeof n.x === "number" && typeof n.y === "number") {
        const fontSize = Math.max(8, 10 / globalScale);
        ctx.font = `${fontSize}px Inter Tight, system-ui, sans-serif`;
        ctx.fillStyle = "#d4d4d8";
        ctx.textAlign = "center";
        ctx.textBaseline = "top";
        ctx.fillText(n.label, n.x, n.y + nodeVal(n) + 2);
      }
    },
    [selectedId, highlightSet, nodeVal],
  );

  if (data.nodes.length === 0) {
    return (
      <div
        ref={containerRef}
        className="w-full h-full flex items-center justify-center text-zinc-500 text-sm"
      >
        No episodes yet — interact with the orchestrator to seed the graph.
      </div>
    );
  }

  return (
    <div ref={containerRef} className="w-full h-full relative">
      <ForceGraph2D
        ref={fgRef as unknown as React.Ref<unknown>}
        width={size.w}
        height={size.h}
        graphData={graphData}
        backgroundColor="#09090b"
        nodeId="id"
        nodeLabel={(n: GraphNode) => n.label}
        nodeVal={nodeVal}
        nodeColor={nodeColor}
        linkColor={() => "rgba(63, 63, 70, 0.6)"}
        linkWidth={(l: GraphLink) =>
          Math.max(0.5, Math.min(3, (l.weight ?? 1) * 0.5))
        }
        cooldownTicks={120}
        onNodeClick={handleNodeClick}
        nodeCanvasObjectMode={nodeCanvasObjectMode}
        nodeCanvasObject={nodeCanvasObject}
        onEngineStop={handleEngineStop}
      />
    </div>
  );
}

export default GraphView;
