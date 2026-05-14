import { KnowledgeClient } from "@/components/knowledge/KnowledgeClient";
import type { CategoryItemData } from "@/components/knowledge/CategoryItem";
import { loadKnowledgeStats } from "@/lib/dashboard/live-data";

export const dynamic = "force-dynamic";

export default async function KnowledgePage() {
  const stats = await loadKnowledgeStats();
  const categories: CategoryItemData[] = [
    { id: "all", label: "All indexed pages", count: stats?.pages ?? 0 },
    { id: "chunks", label: "Chunks", count: stats?.chunks ?? 0 },
    { id: "embedded", label: "Embedded chunks", count: stats?.embedded ?? 0 },
  ];
  // E2-15: distinguish "stats unavailable" (probe failed) from "0 pages
  // genuinely indexed" so operators can tell whether the gbrain CLI / qdrant
  // is broken vs the index is just empty.
  const memoryStatus = stats
    ? `memory · ${stats.pages} pages · ${stats.chunks} chunks`
    : "memory · stats unavailable (gbrain probe failed — see /settings)";
  return (
    <KnowledgeClient
      categories={categories}
      defaultCategoryId="all"
      tags={[]}
      // E2-16: graph data is intentionally empty here; the loaders aren't
      // implemented yet. KnowledgeClient renders these as no-ops; they
      // remain in the props contract so adding loaders later is non-breaking.
      graphNodes={[]}
      graphEdges={[]}
      factsByCategory={{ all: [] }}
      memoryStatusLabel={memoryStatus}
    />
  );
}
