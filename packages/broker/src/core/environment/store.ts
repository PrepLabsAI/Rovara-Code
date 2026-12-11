// The Environment of a repository, as the broker stores and reads it (ENVREC; the shapes a client sees are in packages/code-api/src/environment.ts).
//
// Rows, in the project's own partition (`projectPk`), beside the project's revisions and its test environment (their prefixes are `REV#` and `TESTENV#`, so these never collide):
//   ENV#<repo>#REV#<8 digits>  one saved revision, immutable, never edited or deleted (a task that pinned it reads it as long as it lives);
//   ENV#<repo>#CURRENT         the revision the NEXT task uses: the only item a save updates.
// `<repo>` is the repository's name in the project (`AgentXNameSchema`: no `#`).
//
// Reading is tolerant (arch rule 8) and never throws on what a row holds: a pointer or revision that is missing or does not read is `unreadable`, a record made for another address than the project's repository now
// has is `address_changed` (a repository removed and added again under the same name must not run the old repository's commands), and no pointer is `not_set_up`. None of these refuses anything here: the caller
// decides (a task runs with nothing installed for that repository and says so; the setup check refuses).
import { createHash } from "node:crypto";
import { z } from "zod";
import { agentXError, canonicalJson, isPureMetaRepository, projectPk, type DocumentKey, type DocumentStore, type OrgId, type StoredDocument } from "@agentx/contracts";
import { EnvironmentRevisionSchema, type EnvironmentRevision, type EnvironmentState } from "@preplabsai/rovara-code-api";

const REVISION_WIDTH = 8;
export { ENVIRONMENT_STEP_SECONDS } from "@agentx/environment";

const keyOf = (orgId: OrgId, project: string, sk: string): DocumentKey => ({ pk: projectPk(orgId, project), sk });
export const environmentRevisionKey = (orgId: OrgId, project: string, repo: string, revision: number): DocumentKey => keyOf(orgId, project, `ENV#${repo}#REV#${String(revision).padStart(REVISION_WIDTH, "0")}`);
/** The remembered scan of one repository at one commit (SCAN): `ENVSCAN#<hash of the address>#<commit>#<scanner version>`, in the project's partition. Written only by `scan.ts`, expires on its own (7 days). */
export const environmentScanKey = (orgId: OrgId, project: string, urlHash: string, commit: string, scannerVersion: string): DocumentKey => keyOf(orgId, project, `ENVSCAN#${urlHash}#${commit}#${scannerVersion}`);
/** The last answer for a repository that was NOT remembered (the host could not answer, or a limit ended the scan): repeated calls within a minute answer it again instead of reading the host again. One row per project and repository name. */
export const environmentScanRecentKey = (orgId: OrgId, project: string, repo: string): DocumentKey => keyOf(orgId, project, `ENVSCANRECENT#${repo}`);
/** The last scan of a repository that READ it (whole or cut the same way every time), whatever commit it was made at: what a task falls back on when the code host cannot be asked just now. One row per project and repository name, written only by `scan.ts`. */
export const environmentScanLastKey = (orgId: OrgId, project: string, repo: string): DocumentKey => keyOf(orgId, project, `ENVSCANLAST#${repo}`);
/** The project's profile (ONE-PLAN 1210 M6b): `ENVPROFILE`, one row per project in its partition, replaced as a whole under a version check. Expires never; a profile is re-proved, not aged out. */
export const environmentProfileKey = (orgId: OrgId, project: string): DocumentKey => keyOf(orgId, project, "ENVPROFILE");
export const environmentCurrentKey = (orgId: OrgId, project: string, repo: string): DocumentKey => keyOf(orgId, project, `ENV#${repo}#CURRENT`);

/** The part of a project repository a record is bound to. */
export interface EnvironmentRepository { name: string; url: string; path: string; githubRepositoryId?: number | undefined }

const RepositoryShape = z.object({ name: z.string().regex(/^[a-z][a-z0-9-]{0,62}$/u), url: z.string(), path: z.string().optional(), githubRepositoryId: z.number().int().optional() });
/** The repositories of a stored project definition that a worker clones as code, read tolerantly (one that does not read is left out: it can have no record; a pure meta repository is never code, so it has no setup). */
export function environmentRepositoriesOf(value: unknown): EnvironmentRepository[] {
  if (!Array.isArray(value)) return [];
  return (value as unknown[]).filter((entry) => !isPureMetaRepository(entry)).flatMap((entry) => { const parsed = RepositoryShape.safeParse(entry); return parsed.success ? [{ ...parsed.data, path: parsed.data.path ?? `repo/${parsed.data.name}` }] : []; });
}

/** What a revision holds, as the thing a task pins and a save compares: the text that runs and the secret names a line is given (SECRETS), never where it came from or who saved it. A line with no secrets hashes as before. */
export type EnvironmentBody = Pick<EnvironmentRevision, "repo" | "repoUrl" | "install" | "checks"> & { githubRepositoryId?: number | undefined };

export function environmentDigest(body: EnvironmentBody): string {
  const checks = body.checks.map((check) => ({ id: check.id, label: check.label, text: check.text, ...(check.kind === undefined ? {} : { kind: check.kind }),
    ...(check.reportPath === undefined ? {} : { reportPath: check.reportPath }), ...(check.coveragePath === undefined ? {} : { coveragePath: check.coveragePath }),
    ...(check.sarifPath === undefined ? {} : { sarifPath: check.sarifPath }), ...(check.selectArgs === undefined ? {} : { selectArgs: check.selectArgs }),
    ...(check.timeoutSeconds === undefined ? {} : { timeoutSeconds: check.timeoutSeconds }) }));
  return createHash("sha256").update(canonicalJson({ repo: body.repo, repoUrl: body.repoUrl, ...(body.githubRepositoryId === undefined ? {} : { githubRepositoryId: body.githubRepositoryId }), install: body.install.map((line) => (line.secrets === undefined || line.secrets.length === 0 ? line.text : { text: line.text, secrets: line.secrets })), checks })).digest("hex");
}

const addressOf = (url: string): string => url.trim().toLowerCase().replace(/\.git$/u, "").replace(/\/+$/u, "");

/** Whether a record made for `revision.repoUrl` still belongs to this repository of the project. */
export function recordBelongsTo(revision: Pick<EnvironmentRevision, "repoUrl" | "githubRepositoryId">, repository: Pick<EnvironmentRepository, "url" | "githubRepositoryId">): boolean {
  if (revision.githubRepositoryId !== undefined && repository.githubRepositoryId !== undefined && revision.githubRepositoryId !== repository.githubRepositoryId) return false;
  return addressOf(revision.repoUrl) === addressOf(repository.url);
}

/** A revision row read through its schema, or undefined when it is missing, does not read, or is not the one the pointer or the pin named (its digest differs). */
function revisionOf(row: StoredDocument | undefined, repo: string, digest?: string): EnvironmentRevision | undefined {
  if (row === undefined) return undefined;
  const parsed = EnvironmentRevisionSchema.safeParse(row);
  if (!parsed.success || parsed.data.repo !== repo) return undefined;
  return digest !== undefined && parsed.data.digest !== digest ? undefined : parsed.data;
}

export async function readEnvironmentRevision(store: Pick<DocumentStore, "get">, orgId: OrgId, project: string, repo: string, revision: number, digest?: string): Promise<EnvironmentRevision | undefined> {
  try { return revisionOf(await store.get(environmentRevisionKey(orgId, project, repo, revision)), repo, digest); } catch { return undefined; }
}

/**
 * A revision a task PINNED, read again. Revisions are immutable, so one that was readable when the task started and is not now is a store fault, never "nothing to install": a store error and a missing row throw (the
 * operation is redelivered), and only a row that is there but does not read (damaged) is `undefined`.
 */
export async function readPinnedRevision(store: Pick<DocumentStore, "get">, orgId: OrgId, project: string, repo: string, revision: number, digest: string): Promise<EnvironmentRevision | undefined> {
  const row = await store.get(environmentRevisionKey(orgId, project, repo, revision));
  if (row === undefined) throw agentXError("RUNTIME_UNAVAILABLE", "a saved setup this task started with could not be read right now; trying again");
  return revisionOf(row, repo, digest);
}

/** The pointer of a repository: its revision number, or undefined when there is no pointer (`"none"`) or it does not read (`"damaged"`). */
export type EnvironmentPointer = { kind: "none" } | { kind: "damaged"; revision?: number } | { kind: "ok"; revision: number; digest: string };
export async function readEnvironmentPointer(store: Pick<DocumentStore, "get">, orgId: OrgId, project: string, repo: string): Promise<EnvironmentPointer> {
  const row = await store.get(environmentCurrentKey(orgId, project, repo));
  if (row === undefined) return { kind: "none" };
  const revision = row["revision"];
  if (typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < 1) return { kind: "damaged" };
  return typeof row["digest"] === "string" && row["repo"] === repo ? { kind: "ok", revision, digest: row["digest"] } : { kind: "damaged", revision };
}

export interface EnvironmentRead { state: EnvironmentState; revision?: EnvironmentRevision; digest?: string }

/** The repository's current Environment as the next task would use it. Never throws on a row: a store that cannot answer reads as `unreadable` (a task then runs with nothing installed there, and says so). */
export async function readEnvironment(store: Pick<DocumentStore, "get">, orgId: OrgId, project: string, repository: EnvironmentRepository): Promise<EnvironmentRead> {
  try {
    const pointer = await readEnvironmentPointer(store, orgId, project, repository.name);
    if (pointer.kind === "none") return { state: "not_set_up" };
    if (pointer.kind === "damaged") return { state: "unreadable" };
    const revision = await readEnvironmentRevision(store, orgId, project, repository.name, pointer.revision, pointer.digest);
    if (revision === undefined) return { state: "unreadable" };
    return recordBelongsTo(revision, repository) ? { state: "set_up", revision, digest: pointer.digest } : { state: "address_changed" };
  } catch {
    return { state: "unreadable" };
  }
}
