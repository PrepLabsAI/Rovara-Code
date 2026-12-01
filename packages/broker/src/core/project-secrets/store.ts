// A project's secrets: the SETTINGS rows and the ONE reader of a value (SECRETS; rules in control.ts and exchange.ts).
//
//   Row   `<project partition>` / `SECRET#<NAME>`   { entityType, orgId, project, name, state: set | being_removed, revision, setAt, setBy, secretVersionId, requestId, removedAt?, removedBy? }
//
// A row holds who set the secret, when and a revision; it NEVER holds the value, a length, a hash or a fragment. The value is the secret `projectSecretStoreName` names, in the company's secret store, at the version
// the row names (a save that lost its row's fence leaves a version nobody reads). A row that is not exactly this company's and project's well-formed row for this name reads as "not set": nothing is handed to a
// worker on a guess. A removed secret's row stays for the recovery window (the secret waits 7 days to be deleted), then reads as not set.
import {
  PROJECT_SECRET_ENTITY, PROJECT_SECRET_SK_PREFIX, isProjectSecretName, projectSecretKey, projectSecretStoreName, projectPk,
  type DocumentStore, type OrgId, type StoredDocument,
} from "@agentx/contracts";
import { PROJECT_SECRET_RECOVERY_DAYS, PROJECT_SECRET_VALUE_MAX, PROJECT_SECRET_VALUE_MIN, isStandInValue, type ProjectSecretStatus } from "@preplabsai/rovara-code-api";
import type { ConnectionSecrets } from "../../connections/org-secrets.js";

export const PROJECT_SECRET_RECOVERY_MS = PROJECT_SECRET_RECOVERY_DAYS * 24 * 60 * 60 * 1000;

export interface ProjectSecretRow {
  name: string;
  state: "set" | "being_removed";
  revision: number;
  setAt: string;
  setBy: string;
  secretVersionId: string | undefined;
  requestId: string | undefined;
  removedAt: string | undefined;
  removedBy: string | undefined;
}

const text = (value: unknown): string | undefined => (typeof value === "string" && value !== "" ? value : undefined);

/** This company's and project's well-formed row for this name, or undefined for no row and for anything else (a foreign orgId, another key, a damaged field). */
export function parseProjectSecretRow(row: StoredDocument | undefined, orgId: OrgId, project: string, name: string): ProjectSecretRow | undefined {
  if (row === undefined) return undefined;
  const key = projectSecretKey(orgId, project, name);
  const revision = row["revision"];
  const state = row["state"];
  if (row["pk"] !== key.pk || row["sk"] !== key.sk || row["entityType"] !== PROJECT_SECRET_ENTITY || row["orgId"] !== orgId || row["project"] !== project || row["name"] !== name) return undefined;
  if ((state !== "set" && state !== "being_removed") || typeof revision !== "number" || !Number.isInteger(revision) || revision < 1) return undefined;
  const setAt = text(row["setAt"]);
  const setBy = text(row["setBy"]);
  if (setAt === undefined || setBy === undefined) return undefined;
  return { name, state, revision, setAt, setBy, secretVersionId: text(row["secretVersionId"]), requestId: text(row["requestId"]), removedAt: text(row["removedAt"]), removedBy: text(row["removedBy"]) };
}

/** The row now: a removal older than the recovery window is over, and reads as no row (the secret is gone). `revision` still counts on, for the next signed write. */
export function effectiveState(row: ProjectSecretRow | undefined, now: number): "not_set" | "set" | "being_removed" {
  if (row === undefined) return "not_set";
  if (row.state === "set") return "set";
  const removed = row.removedAt === undefined ? Number.NaN : Date.parse(row.removedAt);
  return Number.isFinite(removed) && now < removed + PROJECT_SECRET_RECOVERY_MS ? "being_removed" : "not_set";
}

/** One name's status line (the shape every route answer uses). Never a value. */
export function projectSecretStatus(name: string, row: ProjectSecretRow | undefined, now: number): ProjectSecretStatus {
  const state = effectiveState(row, now);
  if (row === undefined || state === "not_set") return { name, state: "not_set", revision: row?.revision ?? 0 };
  return { name, state, revision: row.revision, setAt: row.setAt, setBy: row.setBy, ...(state === "being_removed" && row.removedAt !== undefined ? { removedAt: row.removedAt } : {}) };
}

/** Every secret row of a project, parsed (a row that does not read is left out). Pages through the partition. */
export async function readProjectSecretRows(store: Pick<DocumentStore, "query">, orgId: OrgId, project: string): Promise<ProjectSecretRow[]> {
  const rows: ProjectSecretRow[] = [];
  let cursor: string | undefined;
  do {
    const page = await store.query({ pk: projectPk(orgId, project), sk: { op: "beginsWith", prefix: PROJECT_SECRET_SK_PREFIX }, limit: 100, ...(cursor === undefined ? {} : { cursor }) });
    for (const item of page.items) {
      const name = typeof item["name"] === "string" ? item["name"] : "";
      if (!isProjectSecretName(name)) continue;
      const row = parseProjectSecretRow(item, orgId, project, name);
      if (row !== undefined) rows.push(row);
    }
    cursor = page.cursor;
  } while (cursor !== undefined && rows.length < 1_000);
  return rows;
}

/**
 * THE reader of project secret values. Its only caller is the worker exchange (exchange.ts). It reads the version the row names, only while the row says `set`; a name with no live row, a row being removed, a
 * secret with no row and a value that is not one plain line are all "not set". Nothing it throws quotes the value, the secret's name or the store's own words.
 */
export function projectSecretReader(input: { env: string; store: Pick<DocumentStore, "get">; secrets: Pick<ConnectionSecrets, "read">; now?: () => number }): (orgId: OrgId, project: string, name: string) => Promise<string | undefined> {
  const now = input.now ?? Date.now;
  return async (orgId, project, name) => {
    const storeName = projectSecretStoreName(input.env, orgId, project, name);
    if (storeName === undefined) return undefined;
    const row = parseProjectSecretRow(await input.store.get(projectSecretKey(orgId, project, name)), orgId, project, name);
    if (row === undefined || effectiveState(row, now()) !== "set" || row.secretVersionId === undefined) return undefined;
    const value = await input.secrets.read(orgId, storeName, row.secretVersionId);
    // A value the redactor could not hide (too short) or that is not one plain line is "not set": it is never handed out.
    return value === undefined || value.length < PROJECT_SECRET_VALUE_MIN || value.length > PROJECT_SECRET_VALUE_MAX || isStandInValue(value) || /[\p{Cc}\p{Cf}]/u.test(value) ? undefined : value;
  };
}
