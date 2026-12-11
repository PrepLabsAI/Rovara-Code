// `GET /v1/dev/projects/{project}/environment` and `PUT /v1/dev/projects/{project}/environment/{repo}` (ENVREC), and SAVE's `GET .../environment/{repo}/revisions` and `POST .../environment/{repo}/restore`. The caller's access (the project is the caller's company's and theirs to use, and whether they may save) is decided
// by `developer-routes.ts`, which hands this file the project's repositories and a yes or no; this file reads and saves. Rows and rules: core/environment/store.ts and save.ts.
import { agentXError, type AuditSink, type DocumentStore, type OrgId, type ProjectProfile } from "@agentx/contracts";
import { ENVIRONMENT_WORDS, environmentReadiness, environmentSummaryOf, type EnvironmentRevision, type EnvironmentState, type EnvironmentView } from "@preplabsai/rovara-code-api";
import { readEnvironment, readEnvironmentPointer, type EnvironmentRepository } from "../core/environment/store.js";
import { saveEnvironment } from "../core/environment/save.js";
import { pendingByRepo } from "../core/environment/session-skip.js";
import { pendingReview } from "../core/environment/review.js";
import { listRevisions, restoreEnvironment } from "../core/environment/restore.js";
import { readProjectProfile } from "../core/environment/profile-store.js";

const WORDS: Partial<Record<EnvironmentState, string>> = { not_set_up: ENVIRONMENT_WORDS.notSetUp, unreadable: ENVIRONMENT_WORDS.unreadable, address_changed: ENVIRONMENT_WORDS.addressChanged };

/** A revision as a client reads it: the stored row without its keys. */
function shown(revision: EnvironmentRevision): EnvironmentRevision {
  const { pk: _pk, sk: _sk, entityType: _entityType, orgId: _orgId, project: _project, ...rest } = revision as EnvironmentRevision & Record<string, unknown>;
  void _pk; void _sk; void _entityType; void _orgId; void _project;
  return rest;
}

export interface EnvironmentRouteInput {
  method: "GET" | "PUT" | "POST";
  /** With `repo`: `revisions` (GET) lists the repository's history, `restore` (POST) puts an earlier revision back as a new one. */
  tail?: "revisions" | "restore";
  store: DocumentStore;
  audit: AuditSink;
  now: () => number;
  orgId: OrgId;
  project: string;
  /** The project's repositories as its current revision lists them (the records that count). */
  repositories: readonly EnvironmentRepository[];
  /** The repository a save names (`PUT` only). */
  repo?: string;
  personId: string;
  /** Whether this person may save (the project's administrator, or a live company owner or admin). Asked only for a PUT. */
  maySave: () => Promise<boolean>;
  body?: unknown;
}

export async function environmentRoute(input: EnvironmentRouteInput): Promise<unknown> {
  if (input.method === "GET" && input.tail === undefined) {
    // What each repository waits for, from the project's last Get ready run (a package token): one pointer read and one rows read, and only when a row says so.
    const pending = await pendingByRepo(input.store, input.orgId, input.project);
    const repos = await Promise.all(input.repositories.map(async (repository) => {
      const read = await readEnvironment(input.store, input.orgId, input.project, repository);
      const words = WORDS[read.state];
      // G1: a repository that does not read still has a pointer number, so a Save over it can say which revision it replaces.
      const pointer = read.state === "unreadable" || read.state === "address_changed" ? await readEnvironmentPointer(input.store, input.orgId, input.project, repository.name).catch(() => undefined) : undefined;
      const number = pointer === undefined || pointer.kind === "none" ? undefined : pointer.revision;
      const readiness = environmentReadiness({ state: read.state, proved: read.revision?.proved, pending: (read.revision?.pending?.length ?? 0) > 0 });
      // What the latest Get ready run's AI changed here that nobody saved yet: so a person knows what to review (a failing read of it leaves the repository's own view as it was).
      const review = await pendingReview(input.store, input.orgId, input.project, repository.name, read.revision?.revision ?? number ?? 0).catch(() => undefined);
      const waiting = pending.get(repository.name);
      return { repo: repository.name, state: read.state, ...(words === undefined ? {} : { words }), ...(read.revision === undefined ? {} : { current: shown(read.revision) }), ...(number === undefined ? {} : { revision: number }), readiness, ...(review === undefined ? {} : { review }), ...(waiting === undefined ? {} : { pending: waiting }) };
    }));
    return { repos, summary: environmentSummaryOf(repos) } satisfies EnvironmentView;
  }
  const repository = input.repositories.find((candidate) => candidate.name === input.repo);
  if (repository === undefined) throw agentXError("NOT_FOUND", "repository not found");
  if (input.tail === "revisions") return listRevisions(input.store, input.orgId, input.project, repository.name);
  if (!await input.maySave()) throw agentXError("FORBIDDEN", "Only a company owner or admin, or this project's administrator, may save an Environment");
  const write = { orgId: input.orgId, project: input.project, repository, repositories: input.repositories, by: input.personId, body: input.body };
  return (input.tail === "restore" ? restoreEnvironment : saveEnvironment)({ store: input.store, now: input.now, audit: input.audit }, write);
}

/** What `GET .../profile` says when no Get ready run has saved a profile yet. A designed absence: Cloud reads the 404 as "not checked yet", never as an error. */
export const PROFILE_NOT_YET = "Rovara has not saved a profile for this project yet";

/**
 * `GET /v1/dev/projects/{project}/profile` (row 141): the profile the end of a Get ready run saved (`recordRunInProfile`, core/environment/profile-run.ts): what Rovara can read, build, test, run and see of CI, per repository. The caller's
 * access (the project is the caller's own company's and theirs to use) is decided by `developer-routes.ts` before this is asked, so any member who may use the project reads it; another company's project never gets here (it is a 404 first).
 * Read tolerantly and never written here; no project secret value is in it (names, commands and counts only).
 */
export async function profileRoute(input: { store: Pick<DocumentStore, "get">; orgId: OrgId; project: string }): Promise<ProjectProfile> {
  const profile = await readProjectProfile(input.store, input.orgId, input.project);
  if (profile === undefined) throw agentXError("NOT_FOUND", PROFILE_NOT_YET);
  return profile;
}

/** How long a create waits for one automatic Get ready start before it moves on (the start itself may still finish). */
export const GET_READY_AUTO_START_WAIT_MS = 20_000;
/** The most automatic starts a bulk create makes at once. */
export const GET_READY_AUTO_START_AT_ONCE = 4;
/** The most projects of one bulk create that start Get ready by themselves (the first ones created); the rest start nothing and show the normal Get ready button. */
export const GET_READY_AUTO_START_BULK_MAX = 10;

/**
 * Row 140: a project is prepared without anyone finding a button. Right after a project is created, on every create path (web, CLI and bulk), Code starts Get ready for it, each start with a fresh request id (the id is no guard against a second start; what stops one is that a name already taken, a duplicate row and a revision above 1 are not creates, and the core refuses a second run with WORKSPACE_BUSY).
 * BEST EFFORT: a start that is refused, fails or is slow never fails the create (the person can still press Get ready, and no task waits for it), and the log line names only the project and the refusal's code, never a message.
 * `start` is the Get ready start as the person (`POST .../environment/session`); the run's cost is the run's own and shows on the project's setup status.
 */
export async function startGetReadyBestEffort(input: {
  project: string; requestId: string; start: (body: { requestId: string }) => Promise<unknown>; log: (entry: Record<string, unknown>) => void; waitMs?: number;
}): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const gave = new Promise<never>((_resolve, reject) => { timer = setTimeout(() => { reject(new Error("get ready start timed out")); }, input.waitMs ?? GET_READY_AUTO_START_WAIT_MS); });
    await Promise.race([input.start({ requestId: input.requestId }), gave]);
    input.log({ event: "project.get_ready_auto_started", project: input.project });
    return true;
  } catch (error) {
    const code = (error as { code?: unknown } | null)?.code;
    input.log({ event: "project.get_ready_auto_start_failed", project: input.project, reason: typeof code === "string" ? code : "error" });
    return false;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
