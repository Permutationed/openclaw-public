"use client";
import * as React from "react";
import { Pill } from "@/components/ui/Pill";
import { Button, Input, Textarea } from "@/components/ui/primitives";
import { Categories } from "./Categories";
import type { CategoryItemData } from "./CategoryItem";
import { KnowledgeGraphCanvas, type GraphNode, type GraphEdge } from "./KnowledgeGraphCanvas";
import { FactList } from "./FactList";
import type { FactData } from "./Fact";

export type KnowledgeClientProps = {
  categories: CategoryItemData[];
  defaultCategoryId?: string;
  tags: { label: string; accent?: boolean }[];
  graphNodes: GraphNode[];
  graphEdges: GraphEdge[];
  /** Facts indexed by category id; falls back to all-facts. */
  factsByCategory: Record<string, FactData[]>;
  memoryStatusLabel?: string;
};

export function KnowledgeClient({
  categories,
  defaultCategoryId,
  tags,
  graphNodes,
  graphEdges,
  factsByCategory,
  memoryStatusLabel = "memory · status unknown",
}: KnowledgeClientProps) {
  const initial =
    defaultCategoryId ?? categories.find((c) => c.id !== "stale")?.id ?? null;
  const [selectedId, setSelectedId] = React.useState<string | null>(initial);
  const [query, setQuery] = React.useState("");
  const [factOpen, setFactOpen] = React.useState(false);
  const [factTitle, setFactTitle] = React.useState("");
  const [factBody, setFactBody] = React.useState("");
  const [notice, setNotice] = React.useState<string | null>(null);
  const [busy, setBusy] = React.useState(false);

  const selected = categories.find((c) => c.id === selectedId) ?? categories[0];
  const allFacts = (selectedId && factsByCategory[selectedId]) || factsByCategory.all || [];
  const facts = React.useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return allFacts;
    // Don't include `fact.updated` in the search corpus — it's a
    // locale-formatted date string and matches like "2026" returned
    // every fact dated this year. Title / body / author / tags are the
    // real searchable surfaces.
    return allFacts.filter((fact) =>
      [fact.title, fact.body, fact.author, ...fact.tags.map((t) => t.label)]
        .filter(Boolean)
        .some((value) => String(value).toLowerCase().includes(q)),
    );
  }, [allFacts, query]);

  async function sweepStale() {
    setBusy(true);
    setNotice("Sweeping stale gbrain embeddings...");
    try {
      const r = await fetch("/api/kg/sweep-stale", { method: "POST" });
      const j = (await r.json().catch(() => ({}))) as { error?: string };
      if (!r.ok) throw new Error(j.error ?? `status ${r.status}`);
      setNotice("Stale knowledge sweep completed.");
    } catch (err) {
      setNotice(`Stale sweep failed: ${(err as Error).message}`);
    } finally {
      setBusy(false);
    }
  }

  async function addFact() {
    if (!factTitle.trim() || !factBody.trim() || busy) return;
    setBusy(true);
    setNotice("Writing fact to local gbrain...");
    try {
      const r = await fetch("/api/kg/fact", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ title: factTitle, content: factBody }),
      });
      const j = (await r.json().catch(() => ({}))) as {
        slug?: string;
        error?: string;
      };
      if (!r.ok) throw new Error(j.error ?? `status ${r.status}`);
      setNotice(`Fact written to ${j.slug ?? "gbrain"}. Refresh to see the indexed result.`);
      setFactTitle("");
      setFactBody("");
      setFactOpen(false);
    } catch (err) {
      setNotice(`Fact write failed: ${(err as Error).message}`);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="bg-surface min-h-full">
      <div className="flex flex-col gap-3 border-b-2 border-ink bg-surface-2 px-7 py-3.5 xl:flex-row xl:items-center xl:justify-between">
        <div className="text-sm text-ink-soft min-w-0">
          workspace / <span className="text-ink font-bold">Knowledge</span>
        </div>
        <div className="flex flex-wrap items-center gap-2 min-w-0">
          <Pill variant={categories.length > 0 ? "ok" : "warn"}>
            {memoryStatusLabel}
          </Pill>
          <Input
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search facts, tags, sources…"
            className="min-w-[220px] flex-1 sm:flex-none sm:w-[340px]"
            aria-label="Search knowledge"
          />
          <Button variant="ghost" size="sm" disabled={busy} onClick={sweepStale}>
            Sweep stale ↓
          </Button>
          <Button
            variant="primary"
            size="sm"
            aria-expanded={factOpen}
            onClick={() => setFactOpen((v) => !v)}
          >
            + Fact
          </Button>
        </div>
      </div>
      {notice ? (
        <div className="border-b-2 border-ink bg-surface px-7 py-2 font-mono text-xs text-ink-soft">
          {notice}
        </div>
      ) : null}
      {factOpen ? (
        <div className="border-b-2 border-ink bg-surface px-7 py-4">
          <Input
            value={factTitle}
            onChange={(e) => setFactTitle(e.target.value)}
            placeholder="Fact title"
            aria-label="Fact title"
          />
          <Textarea
            value={factBody}
            onChange={(e) => setFactBody(e.target.value)}
            rows={4}
            placeholder="Fact body"
            aria-label="Fact body"
            className="mt-3"
          />
          <div className="mt-3 flex flex-wrap gap-2">
            <Button size="sm" variant="ghost" onClick={() => setFactOpen(false)}>
              Close
            </Button>
            <Button
              size="sm"
              variant="primary"
              disabled={busy || !factTitle.trim() || !factBody.trim()}
              onClick={addFact}
            >
              {busy ? "Writing..." : "Write local fact"}
            </Button>
          </div>
        </div>
      ) : null}
      <div className="grid grid-cols-1 lg:grid-cols-[280px_1fr_1fr] h-[720px]">
        <Categories
          categories={categories}
          selectedId={selectedId}
          onSelect={setSelectedId}
          tags={tags}
        />
        <KnowledgeGraphCanvas
          category={selected?.label ?? "knowledge"}
          nodes={graphNodes}
          edges={graphEdges}
        />
        <FactList
          category={selected?.label ?? "knowledge"}
          totalEntries={selected?.count ?? facts.length}
          facts={facts}
        />
      </div>
    </div>
  );
}
