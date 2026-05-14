"use client";
import * as React from "react";
import { PageHeader } from "@/components/shell/PageHeader";
import { KpiCard } from "@/components/ui/KpiCard";
import { Panel, PanelHeader } from "@/components/ui/Panel";
import { CompanyList } from "./CompanyList";
import { CompanyDetail } from "./CompanyDetail";
import { useAbortablePoll } from "@/hooks/useAbortablePoll";
import type {
  UICompany,
  UICompanyListItem,
  UIFieldSource,
  UIPerson,
  UIProfileChange,
} from "./types";

const POLL_MS = 30_000;
// BUG_AUDIT #086 — bucket "now" so the time-based KPIs ("Profile updates · 7d"
// and "Stale > 30 days") tick over without waiting for new poll data.
const TIME_BUCKET_MS = 60_000;

interface CompaniesResp {
  companies: UICompanyListItem[];
}
interface CompanyDetailResp {
  company: UICompany;
  people: UIPerson[];
}
interface PersonResp {
  person: UIPerson;
  fieldSources: UIFieldSource[];
}
interface ChangesResp {
  changes: UIProfileChange[];
}

interface CompaniesAndChanges {
  companies: UICompanyListItem[];
  changes: UIProfileChange[];
}

interface CompanyDetailBundle {
  detail: CompanyDetailResp;
  changes: UIProfileChange[];
  fieldSources: Record<string, UIFieldSource[]>;
}

async function fetchJson<T>(url: string, signal?: AbortSignal): Promise<T> {
  const r = await fetch(url, { cache: "no-store", signal });
  if (!r.ok) throw new Error(`${url} → ${r.status}`);
  return (await r.json()) as T;
}

export function LeadsPageClient() {
  const [companies, setCompanies] = React.useState<UICompanyListItem[]>([]);
  const [activeId, setActiveId] = React.useState<string | null>(null);
  const [detail, setDetail] = React.useState<CompanyDetailResp | null>(null);
  const [fieldSources, setFieldSources] = React.useState<
    Record<string, UIFieldSource[]>
  >({});
  const [changes, setChanges] = React.useState<UIProfileChange[]>([]);
  const [changesLoading, setChangesLoading] = React.useState(true);
  const [globalChanges, setGlobalChanges] = React.useState<UIProfileChange[]>(
    [],
  );
  const [query, setQuery] = React.useState("");
  const [error, setError] = React.useState<string | null>(null);

  const pollErrors = React.useRef(0);
  // BUG_AUDIT #086 — bucketed wall-clock for the time-based KPIs.
  const [nowBucket, setNowBucket] = React.useState<number>(() => Date.now());
  React.useEffect(() => {
    const id = setInterval(() => setNowBucket(Date.now()), TIME_BUCKET_MS);
    return () => clearInterval(id);
  }, []);

  // BUG_AUDIT #084 — migrate the company-list + global-change feed onto
  // useAbortablePoll: aborts on unmount, pauses while the tab is hidden,
  // and the seq guard drops stale responses if a faster cycle resolves
  // first. The combined fetcher returns one bundle so we apply both
  // updates atomically (and so a single AbortSignal cancels both legs).
  const fetchListAndChanges = React.useCallback(
    async (signal: AbortSignal): Promise<CompaniesAndChanges> => {
      const [c, ch] = await Promise.all([
        fetchJson<CompaniesResp>("/api/leads-people/companies", signal),
        fetchJson<ChangesResp>(
          "/api/leads-people/changes?limit=200",
          signal,
        ),
      ]);
      return { companies: c.companies, changes: ch.changes };
    },
    [],
  );

  useAbortablePoll<CompaniesAndChanges>({
    fetcher: fetchListAndChanges,
    intervalMs: POLL_MS,
    pauseWhenHidden: true,
    onSuccess: ({ companies: nextCompanies, changes: nextChanges }) => {
      setCompanies(nextCompanies);
      setGlobalChanges(nextChanges);
      setError(null);
      pollErrors.current = 0;
      // Initial selection — only on first arrival when nothing is selected.
      setActiveId((prev) => {
        if (prev) return prev;
        return nextCompanies.length > 0 ? nextCompanies[0].id : null;
      });
    },
    onError: (err) => {
      pollErrors.current += 1;
      if (pollErrors.current >= 3) {
        setError(`failed to load companies: ${err.message}`);
      }
    },
  });

  // BUG_AUDIT #014 — clear detail/changes/field-sources synchronously when
  // activeId changes so we never flash company A's people while company B
  // loads. The previous effect deferred the clear inside the async block,
  // leaving a frame of stale rendering.
  // BUG_AUDIT #085 — share an AbortSignal across the company detail fetch
  // AND every per-person fan-out fetch so a switch (or unmount) cancels
  // the whole tree.
  const fetchCompanyBundle = React.useCallback(
    async (signal: AbortSignal): Promise<CompanyDetailBundle | null> => {
      if (!activeId) return null;
      const [d, ch] = await Promise.all([
        fetchJson<CompanyDetailResp>(
          `/api/leads-people/companies/${encodeURIComponent(activeId)}`,
          signal,
        ),
        fetchJson<ChangesResp>(
          `/api/leads-people/changes?companyId=${encodeURIComponent(
            activeId,
          )}&limit=20`,
          signal,
        ),
      ]);
      const next: Record<string, UIFieldSource[]> = {};
      await Promise.all(
        d.people.map(async (p) => {
          try {
            const pr = await fetchJson<PersonResp>(
              `/api/leads-people/people/${encodeURIComponent(p.id)}`,
              signal,
            );
            next[p.id] = pr.fieldSources;
          } catch (err) {
            // Re-throw aborts so the hook's catch can swallow them; only
            // suppress real per-person failures so one bad person doesn't
            // kill the whole company view.
            if ((err as { name?: string })?.name === "AbortError") throw err;
            next[p.id] = [];
          }
        }),
      );
      return { detail: d, changes: ch.changes, fieldSources: next };
    },
    [activeId],
  );

  // Synchronous reset on activeId change (#014) — runs BEFORE any fetch.
  React.useEffect(() => {
    if (!activeId) {
      setDetail(null);
      setChanges([]);
      setFieldSources({});
      setChangesLoading(false);
      return;
    }
    setDetail(null);
    setChanges([]);
    setFieldSources({});
    setChangesLoading(true);
  }, [activeId]);

  useAbortablePoll<CompanyDetailBundle | null>({
    fetcher: fetchCompanyBundle,
    intervalMs: 0, // one-shot per activeId change
    deps: [activeId],
    pauseWhenHidden: true,
    onSuccess: (bundle) => {
      if (!bundle) {
        setChangesLoading(false);
        return;
      }
      setDetail(bundle.detail);
      setChanges(bundle.changes);
      setFieldSources((prev) => ({ ...prev, ...bundle.fieldSources }));
      setChangesLoading(false);
    },
    onError: (err) => {
      setError(`failed to load company: ${err.message}`);
      setChangesLoading(false);
    },
  });

  const totals = React.useMemo(() => {
    const personCount = companies.reduce((acc, c) => acc + c.personCount, 0);
    // BUG_AUDIT #086 — bucketed `nowBucket` is in the dep list so the KPIs
    // tick every TIME_BUCKET_MS even if the underlying data is unchanged.
    const sevenDayChanges = globalChanges.filter(
      (c) => c.at * 1000 > nowBucket - 7 * 24 * 3600 * 1000,
    ).length;
    const stale = companies.filter((c) => {
      if (!c.lastSyncedAt) return true;
      return nowBucket - c.lastSyncedAt > 30 * 24 * 3600 * 1000;
    }).length;
    return {
      companyCount: companies.length,
      personCount,
      sevenDayChanges,
      stale,
    };
  }, [companies, globalChanges, nowBucket]);

  return (
    <div className="bg-bg min-h-full p-6">
      <div className="mx-auto max-w-[1480px]">
        <PageHeader
          eyebrow="Leads · companies & people"
          title="Leads"
          subtitle="Every important person Qwen has identified across your inbox, calls, and meetings — kept fresh automatically. Read-only view."
        />

        {error ? (
          <div className="mb-4 border-2 border-err bg-surface p-3 font-mono text-xs text-err">
            {error}
          </div>
        ) : null}

        <div className="mb-6 grid grid-cols-2 gap-4 lg:grid-cols-4">
          <KpiCard label="Companies tracked" value={totals.companyCount} />
          <KpiCard label="People tracked" value={totals.personCount} />
          <KpiCard
            label="Profile updates · 7d"
            value={totals.sevenDayChanges}
            delta="QWEN MERGES"
          />
          <KpiCard label="Stale > 30 days" value={totals.stale} />
        </div>

        {companies.length === 0 ? (
          <Panel>
            <PanelHeader title="No companies tracked yet" />
            <div className="p-6 font-mono text-xs text-ink-mute">
              <p className="mb-2">Waiting for the first sync.</p>
              <p>
                Ensure the <span className="text-ink">email_lead_sweep</span> +{" "}
                <span className="text-ink">leads_profile_sync</span> flows are
                enabled in Settings.
              </p>
            </div>
          </Panel>
        ) : (
          <div className="grid grid-cols-1 gap-4 lg:grid-cols-[360px_1fr]">
            <CompanyList
              companies={companies}
              activeId={activeId}
              onSelect={setActiveId}
              query={query}
              onQueryChange={setQuery}
            />
            <div>
              {detail ? (
                <CompanyDetail
                  company={detail.company}
                  people={detail.people}
                  fieldSourcesByPerson={fieldSources}
                  changes={changes}
                  changesLoading={changesLoading}
                />
              ) : (
                <Panel className="p-6 font-mono text-xs text-ink-mute">
                  loading company…
                </Panel>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
