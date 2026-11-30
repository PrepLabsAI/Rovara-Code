// A project's secrets, WRITTEN (SECRETS slice 1; routes: core-host/project-secrets-routes.ts). The rules, in the order they are checked (the company package token's control, company-registry-control.ts, is the template):
//   1. who: the caller says whether the person may write (`mayWrite`: the route read their live standing and asked the capability row `project.secrets.write`); nothing is remembered. A reader sees status lines only.
//   2. the body (strict; `requestId` + `expectedRevision` as every signed write has), the name (capitals, not one the system uses), the value (one plain line, 8 to 4096 characters: a shorter one could not be hidden when
//      printed), then a replay of the same `requestId` answers the status it already made.
//   3. the revision the person saw must still be the row's; a name being removed CAN be set again inside its recovery window (restore, then a new version: round 2, S2); a project holds at most PROJECT_SECRETS_MAX names.
//   4. the audit record (who, which project, name, revision; never the value) is written BEFORE the secret changes; an act whose record cannot be written is not done.
//   5. the secret: a new version of `projectSecretStoreName` (created, or ADOPTED when one already exists with no live row, or restored first when it is scheduled for deletion). A removal schedules the secret's deletion
//      WITH the 7 day recovery window.
//   6. the row, written with a fence on the revision it read AND a check that the project is still active. The row never holds the value.
// `via` is who asked: the form today, the ASK lane's answer later (`"ask"`); it is audited, nothing else changes. No function here returns the value or anything made from it: it is read from the request body once,
// handed to the secret store, and dropped.
import {
  PROJECT_SECRET_ENTITY, AgentXError, agentXError, isProjectSecretName, projectMetaKey, projectSecretKey, projectSecretStoreName, when,
  type DocumentStore, type JsonObject, type OrgId, type StoredDocument, type TransactItem,
} from "@agentx/contracts";
import {
  PROJECT_SECRETS_MAX, PROJECT_SECRET_AUDIT, isStandInValue, PROJECT_SECRET_WORDS, ProjectSecretDeleteRequestSchema, ProjectSecretPutRequestSchema,
  type CodeAuditAction, type ProjectSecretPutRequest, type ProjectSecretStatus, type ProjectSecretsView,
} from "@preplabsai/rovara-code-api";
import { BEING_REMOVED_MESSAGE } from "../../connections/org-secrets.js";
import type { RegistrySecretStore } from "../project-registries/company-registry-control.js";
import { projectIncarnationSettlement, requireProjectIncarnation } from "../project-incarnation.js";
import { effectiveState, parseProjectSecretRow, projectSecretStatus, readProjectSecretRows, type ProjectSecretRow } from "./store.js";

const W = PROJECT_SECRET_WORDS;

export type ProjectSecretVia = "form" | "ask";

export interface ProjectSecretControlDeps {
  store: Pick<DocumentStore, "get" | "query" | "transact">;
  companyId: OrgId;
  project: string;
  env: string;
  /** The company's secret store: writes and deletes only (nothing here reads a value). */
  secrets: RegistrySecretStore;
  now: () => number;
  personId: string;
  /** Whether this person may set, replace or delete (the live standing, asked of the capability table by the caller). */
  mayWrite: boolean;
  via: ProjectSecretVia;
  /** One audit record; throws when it could not be written. `requestId` names the event (a replay records once). */
  record(action: CodeAuditAction, requestId: string, details: JsonObject): Promise<void>;
}

function requireWrite(deps: Pick<ProjectSecretControlDeps, "mayWrite">): void {
  if (!deps.mayWrite) throw agentXError("FORBIDDEN", W.adminOnly);
}

function checkedName(name: string): string {
  if (!/^[A-Z][A-Z0-9_]{0,63}$/u.test(name)) throw agentXError("CONFIG_INVALID", W.nameInvalid);
  if (!isProjectSecretName(name)) throw agentXError("CONFIG_INVALID", W.nameReserved);
  return name;
}

async function readRow(deps: ProjectSecretControlDeps, name: string): Promise<{ raw: StoredDocument | undefined; row: ProjectSecretRow | undefined }> {
  let raw: StoredDocument | undefined;
  try { raw = await deps.store.get(projectSecretKey(deps.companyId, deps.project, name)); } catch { throw agentXError("RUNTIME_UNAVAILABLE", W.unavailable); }
  const row = parseProjectSecretRow(raw, deps.companyId, deps.project, name);
  // A row that is there but is not this project's well-formed row: refuse rather than replace it on a guess.
  if (raw !== undefined && row === undefined) throw agentXError("RUNTIME_UNAVAILABLE", W.unavailable);
  return { raw, row };
}

async function recordOrRefuse(deps: ProjectSecretControlDeps, action: CodeAuditAction, requestId: string, details: JsonObject): Promise<void> {
  try { await deps.record(action, requestId, { project: deps.project, by: deps.personId, via: deps.via, ...details }); } catch { throw agentXError("AUDIT_UNAVAILABLE", W.auditUnavailable); }
}

async function writeRow(deps: ProjectSecretControlDeps, name: string, seen: StoredDocument | undefined, previous: ProjectSecretRow | undefined, next: Record<string, unknown>): Promise<ProjectSecretRow> {
  const key = projectSecretKey(deps.companyId, deps.project, name);
  const item = { ...key, entityType: PROJECT_SECRET_ENTITY, orgId: deps.companyId, project: deps.project, name, revision: (previous?.revision ?? 0) + 1, ...Object.fromEntries(Object.entries(next).filter(([, value]) => value !== undefined)) } as StoredDocument;
  const condition = seen === undefined ? when.absent() : when.eq("revision", previous!.revision);
  let applied: boolean;
  try {
    const meta = await deps.store.get(projectMetaKey(deps.companyId, deps.project));
    const active = projectIncarnationSettlement(deps.companyId, deps.project, meta, requireProjectIncarnation(deps.companyId, deps.project, meta));
    const items: TransactItem[] = [{ kind: "put", item, condition }, { kind: "check", key: projectMetaKey(deps.companyId, deps.project), condition: active }];
    applied = (await deps.store.transact(items)).applied;
  } catch { throw agentXError("RUNTIME_UNAVAILABLE", W.unavailable); }
  if (!applied) throw agentXError("CHANGE_STALE", W.stale);
  const row = parseProjectSecretRow(item, deps.companyId, deps.project, name);
  if (row === undefined) throw agentXError("RUNTIME_UNAVAILABLE", W.unavailable);
  return row;
}

function secretFailure(error: unknown): never {
  if (error instanceof Error && error.message === BEING_REMOVED_MESSAGE) throw agentXError("CONFIG_INVALID", W.beingRemoved);
  throw agentXError("RUNTIME_UNAVAILABLE", W.unavailable);
}

/** The status line of every secret the project has (names and who set them; never a value). Any caller the route admitted reads it. */
export async function projectSecretsView(deps: Pick<ProjectSecretControlDeps, "store" | "companyId" | "project" | "now" | "mayWrite">): Promise<ProjectSecretsView> {
  let rows: ProjectSecretRow[];
  try { rows = await readProjectSecretRows(deps.store, deps.companyId, deps.project); } catch { throw agentXError("RUNTIME_UNAVAILABLE", W.unavailable); }
  const secrets = rows.map((row) => projectSecretStatus(row.name, row, deps.now())).filter((status) => status.state !== "not_set").sort((a, b) => a.name.localeCompare(b.name));
  return { secrets, canEdit: deps.mayWrite };
}

/** The PUT body, strictly; a stand-in Rovara made up is never stored as a secret (it could be mistaken for a real value later). Fixed words, never the value. */
function putBodyOf(raw: unknown): ProjectSecretPutRequest {
  const parsed = ProjectSecretPutRequestSchema.safeParse(raw);
  if (!parsed.success) throw agentXError("CONFIG_INVALID", parsed.error.issues.some((issue) => issue.path[0] === "value") ? W.valueInvalid : W.bodyInvalid);
  if (isStandInValue(parsed.data.value)) throw agentXError("CONFIG_INVALID", W.standIn);
  return parsed.data;
}

/** Sets or replaces one secret. Answers the name's status line. */
export async function putProjectSecret(deps: ProjectSecretControlDeps, rawName: string, readBody: () => unknown): Promise<ProjectSecretStatus> {
  requireWrite(deps);
  const name = checkedName(rawName);
  const body = putBodyOf(readBody());
  const { raw, row } = await readRow(deps, name);
  if (row !== undefined && row.requestId === body.requestId) return projectSecretStatus(name, row, deps.now());
  if (body.expectedRevision !== (row?.revision ?? 0)) throw agentXError("CHANGE_STALE", W.stale);
  const state = effectiveState(row, deps.now());
  // A name in its recovery window can be set again (rotation after a leak must not wait a week): the value is restored first (audited), then a new version is written, and the row says `set` again.
  if (state === "not_set") await refuseOverLimit(deps);
  const storeName = projectSecretStoreName(deps.env, deps.companyId, deps.project, name);
  if (storeName === undefined) throw agentXError("RUNTIME_UNAVAILABLE", W.unavailable);
  const replacing = state === "set" || state === "being_removed";
  await recordOrRefuse(deps, replacing ? PROJECT_SECRET_AUDIT.replace : PROJECT_SECRET_AUDIT.set, body.requestId, { name, revision: (row?.revision ?? 0) + 1 });
  let write: Awaited<ReturnType<RegistrySecretStore["putRegistryToken"]>>;
  try {
    write = await deps.secrets.putRegistryToken(deps.companyId, storeName, body.value, { beforeRestore: () => recordOrRefuse(deps, PROJECT_SECRET_AUDIT.restored, body.requestId, { name }) });
  } catch (error) {
    if (error instanceof AgentXError) throw error;
    return secretFailure(error);
  }
  if (!write.created && !replacing) await deps.record(PROJECT_SECRET_AUDIT.adopted, body.requestId, { project: deps.project, by: deps.personId, via: deps.via, name }).catch(() => undefined);
  const written = await writeRow(deps, name, raw, row, { state: "set", setAt: new Date(deps.now()).toISOString(), setBy: deps.personId, secretVersionId: write.versionId, requestId: body.requestId });
  return projectSecretStatus(name, written, deps.now());
}

async function refuseOverLimit(deps: ProjectSecretControlDeps): Promise<void> {
  let rows: ProjectSecretRow[];
  try { rows = await readProjectSecretRows(deps.store, deps.companyId, deps.project); } catch { throw agentXError("RUNTIME_UNAVAILABLE", W.unavailable); }
  if (rows.filter((row) => effectiveState(row, deps.now()) !== "not_set").length >= PROJECT_SECRETS_MAX) throw agentXError("CONFIG_INVALID", W.tooMany);
}

/** Deletes one secret: the value waits its recovery window, and the row says so. Answers the name's status line. */
export async function deleteProjectSecret(deps: ProjectSecretControlDeps, rawName: string, readBody: () => unknown): Promise<ProjectSecretStatus> {
  requireWrite(deps);
  const name = checkedName(rawName);
  const parsed = ProjectSecretDeleteRequestSchema.safeParse(readBody());
  if (!parsed.success) throw agentXError("CONFIG_INVALID", W.bodyInvalid);
  const body = parsed.data;
  const { raw, row } = await readRow(deps, name);
  if (row !== undefined && row.requestId === body.requestId) return projectSecretStatus(name, row, deps.now());
  if (body.expectedRevision !== (row?.revision ?? 0)) throw agentXError("CHANGE_STALE", W.stale);
  if (row === undefined || effectiveState(row, deps.now()) !== "set") throw agentXError("NOT_FOUND", W.notSet);
  const storeName = projectSecretStoreName(deps.env, deps.companyId, deps.project, name);
  if (storeName === undefined) throw agentXError("RUNTIME_UNAVAILABLE", W.unavailable);
  await recordOrRefuse(deps, PROJECT_SECRET_AUDIT.delete, body.requestId, { name, revision: row.revision + 1 });
  try { await deps.secrets.scheduleDelete(deps.companyId, storeName); } catch (error) { return secretFailure(error); }
  const written = await writeRow(deps, name, raw, row, { state: "being_removed", setAt: row.setAt, setBy: row.setBy, secretVersionId: row.secretVersionId, requestId: body.requestId, removedAt: new Date(deps.now()).toISOString(), removedBy: deps.personId });
  return projectSecretStatus(name, written, deps.now());
}
