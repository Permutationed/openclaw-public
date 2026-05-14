export type SourceKind =
  | "email"
  | "granola"
  | "linkedin"
  | "voice"
  | "hunter"
  | "qwen";

export type CompanyCategory =
  | "biotech"
  | "investor"
  | "partner"
  | "other";

export type DealRole =
  | "decision-maker"
  | "champion"
  | "econ-buyer"
  | "blocker"
  | "user"
  | "unknown";

export interface CompanyRow {
  id: string;
  name: string;
  domain: string;
  category: CompanyCategory | null;
  stage: string | null;
  hq: string | null;
  headcount: number | null;
  notesMd: string | null;
  lastSyncedAt: number | null;
}

export interface CompanyUpsert {
  name?: string | null;
  domain: string;
  category?: CompanyCategory | null;
  stage?: string | null;
  hq?: string | null;
  headcount?: number | null;
  notesMd?: string | null;
}

export interface PersonRow {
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
  dealRole: DealRole | null;
  dealStage: string | null;
  tags: string[];
  lastTouchAt: number | null;
  lastSyncedAt: number | null;
}

export interface PersonUpsert {
  id?: string;
  companyId: string;
  name: string;
  title?: string | null;
  emails?: string[];
  phones?: string[];
  linkedin?: string | null;
  twitter?: string | null;
  location?: string | null;
  notesMd?: string | null;
  dealRole?: DealRole | null;
  dealStage?: string | null;
  tags?: string[];
  lastTouchAt?: number | null;
}

export interface FieldSourceRow {
  id: number;
  personId: string;
  field: string;
  value: string;
  sourceKind: SourceKind;
  sourceRef: string | null;
  confidence: number;
  observedAt: number;
}

export interface FieldSourceInput {
  personId: string;
  field: string;
  value: string;
  sourceKind: SourceKind;
  sourceRef?: string | null;
  confidence?: number;
  observedAt: number;
}

export type PersonEventKind =
  | "email"
  | "meeting"
  | "linkedin"
  | "voice"
  | "qwen-update";

export interface PersonEventRow {
  id: number;
  personId: string;
  companyId: string;
  kind: PersonEventKind;
  summary: string;
  sourceKind: SourceKind;
  sourceRef: string | null;
  at: number;
}

export interface PersonEventInput {
  personId: string;
  companyId: string;
  kind: PersonEventKind;
  summary: string;
  sourceKind: SourceKind;
  sourceRef?: string | null;
  at: number;
}

export interface ProfileChangeRow {
  id: number;
  personId: string | null;
  companyId: string | null;
  field: string;
  prev: string | null;
  next: string | null;
  sourceKind: SourceKind;
  sourceRef: string | null;
  at: number;
}

export interface ProfileChangeInput {
  personId?: string | null;
  companyId?: string | null;
  field: string;
  prev?: string | null;
  next?: string | null;
  sourceKind: SourceKind;
  sourceRef?: string | null;
  at: number;
}
