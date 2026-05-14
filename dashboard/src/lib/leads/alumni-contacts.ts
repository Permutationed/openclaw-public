import { join } from "node:path";
import { env } from "@/lib/env";
import { openLeadsDb, type LeadsDb, type AlumniContactInput, type AlumniContactRow } from "./db";

export type { AlumniContactInput, AlumniContactRow } from "./db";

export function leadsDbPath(): string {
  return join(env.HOME, ".openclaw", "dashboard", "leads.sqlite");
}

export function openAlumniDb(path?: string): LeadsDb {
  return openLeadsDb(path ?? leadsDbPath());
}

export function upsertAlumniContact(
  db: LeadsDb,
  input: AlumniContactInput,
): { row: AlumniContactRow; inserted: boolean } {
  return db.upsertAlumniContact(input);
}

export function findAlumniByQueryName(db: LeadsDb, queryName: string): AlumniContactRow[] {
  return db.findAlumniByQueryName(queryName);
}

export function listAlumniContacts(
  db: LeadsDb,
  opts: { withEmailOnly?: boolean; limit?: number } = {},
): AlumniContactRow[] {
  return db.listAlumniContacts(opts);
}

export function countAlumniContacts(db: LeadsDb): { total: number; withEmail: number } {
  return db.countAlumniContacts();
}
