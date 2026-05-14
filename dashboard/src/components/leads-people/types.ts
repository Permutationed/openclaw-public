/**
 * Shared types for the /leads UI. Mirror the JSON shapes returned by the
 * /api/leads-people/* routes — we keep them here (not in @/lib/leads-people)
 * so the client bundle never accidentally pulls in the better-sqlite3 server
 * code through a barrel re-export.
 */

export interface UICompanyListItem {
  id: string;
  name: string;
  domain: string;
  category: string | null;
  stage: string | null;
  hq: string | null;
  headcount: number | null;
  notesMd: string | null;
  lastSyncedAt: number | null;
  personCount: number;
}

export interface UICompany {
  id: string;
  name: string;
  domain: string;
  category: string | null;
  stage: string | null;
  hq: string | null;
  headcount: number | null;
  notesMd: string | null;
  lastSyncedAt: number | null;
}

export interface UIPerson {
  id: string;
  companyId: string;
  name: string;
  title: string | null;
  emails: string[];
  phones: string[];
  linkedin: string | null;
  twitter: string | null;
  location: string | null;
  notesMd: string | null;
  dealRole: string | null;
  dealStage: string | null;
  tags: string[];
  lastTouchAt: number | null;
  lastSyncedAt: number | null;
}

export interface UIFieldSource {
  id: number;
  personId: string;
  field: string;
  value: string;
  sourceKind: string;
  sourceRef: string | null;
  confidence: number;
  observedAt: number;
}

export interface UIPersonEvent {
  id: number;
  personId: string;
  companyId: string;
  kind: string;
  summary: string;
  sourceKind: string;
  sourceRef: string | null;
  at: number;
}

export interface UIProfileChange {
  id: number;
  personId: string | null;
  companyId: string | null;
  field: string;
  prev: string | null;
  next: string | null;
  sourceKind: string;
  sourceRef: string | null;
  at: number;
}
