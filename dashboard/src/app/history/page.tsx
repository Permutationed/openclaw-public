export const runtime = "nodejs";
export const dynamic = "force-dynamic";

import { HistoryShell } from "@/components/history/HistoryShell";
import type { HistoryTab } from "@/components/history/HistoryTabs";
import { EventsView } from "@/components/history/views/EventsView";
import { TranscriptsView } from "@/components/history/views/TranscriptsView";
import { ScheduleView } from "@/components/history/views/ScheduleView";

function pickTab(value: string | string[] | undefined): HistoryTab {
  const v = Array.isArray(value) ? value[0] : value;
  if (v === "transcripts" || v === "schedule") return v;
  return "events";
}

function pickStringParam(value: string | string[] | undefined): string | undefined {
  if (Array.isArray(value)) return value[0];
  return value;
}

// E2-14: validate session-id format before passing to TranscriptsView so
// arbitrary querystrings can't smuggle non-id chars into downstream
// path/DOM-id construction. Allow alphanumeric, `-`, `_`, `:`, `.`; cap
// length at 128.
const SESSION_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
function pickSessionId(value: string | string[] | undefined): string | undefined {
  const raw = pickStringParam(value);
  if (!raw) return undefined;
  return SESSION_ID_RE.test(raw) ? raw : undefined;
}

export default async function HistoryPage({
  searchParams,
}: {
  searchParams: Promise<{ tab?: string | string[]; id?: string | string[] }>;
}) {
  const params = await searchParams;
  const tab = pickTab(params.tab);
  const sessionId = pickSessionId(params.id);
  return (
    <HistoryShell active={tab}>
      {tab === "events" && <EventsView />}
      {tab === "transcripts" && <TranscriptsView initialSessionId={sessionId} />}
      {tab === "schedule" && <ScheduleView />}
    </HistoryShell>
  );
}
