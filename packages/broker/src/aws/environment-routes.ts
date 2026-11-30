// `GET /v1/dev/projects/{project}/environment` and `PUT /v1/dev/projects/{project}/environment/{repo}` (ENVREC). The caller's access (the project is the caller's company's and theirs to use, and whether they may save) is decided
// by `developer-routes.ts`, which hands this file the project's repositories and a yes or no; this file reads and saves. Rows and rules: core/environment/store.ts and save.ts.
import { agentXError, type AuditSink, type DocumentStore, type OrgId } from "@agentx/contracts";
import { ENVIRONMENT_WORDS, type EnvironmentRevision, type EnvironmentState, type EnvironmentView } from "@preplabsai/rovara-code-api";
import { readEnvironment, type EnvironmentRepository } from "../core/environment/store.js";
import { saveEnvironment } from "../core/environment/save.js";
import { pendingByRepo } from "../core/environment/session-skip.js";

const WORDS: Partial<Record<EnvironmentState, string>> = { not_set_up: ENVIRONMENT_WORDS.notSetUp, unreadable: ENVIRONMENT_WORDS.unreadable, address_changed: ENVIRONMENT_WORDS.addressChanged };

/** A revision as a client reads it: the stored row without its keys. */
function shown(revision: EnvironmentRevision): EnvironmentRevision {
  const { pk: _pk, sk: _sk, entityType: _entityType, orgId: _orgId, project: _project, ...rest } = revision as EnvironmentRevision & Record<string, unknown>;
  void _pk; void _sk; void _entityType; void _orgId; void _project;
  return rest;
}

export interface EnvironmentRouteInput {
  method: "GET" | "PUT";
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
  if (input.method === "GET") {
    // What each repository waits for, from the project's last Get ready run (a package token): one pointer read and one rows read, and only when a row says so.
    const pending = await pendingByRepo(input.store, input.orgId, input.project);
    const repos = await Promise.all(input.repositories.map(async (repository) => {
      const read = await readEnvironment(input.store, input.orgId, input.project, repository);
      const words = WORDS[read.state];
      const waiting = pending.get(repository.name);
      return { repo: repository.name, state: read.state, ...(words === undefined ? {} : { words }), ...(read.revision === undefined ? {} : { current: shown(read.revision) }), ...(waiting === undefined ? {} : { pending: waiting }) };
    }));
    return { repos } satisfies EnvironmentView;
  }
  const repository = input.repositories.find((candidate) => candidate.name === input.repo);
  if (repository === undefined) throw agentXError("NOT_FOUND", "repository not found");
  if (!await input.maySave()) throw agentXError("FORBIDDEN", "Only a company owner or admin, or this project's administrator, may save an Environment");
  return saveEnvironment({ store: input.store, now: input.now, audit: input.audit }, { orgId: input.orgId, project: input.project, repository, repositories: input.repositories, by: input.personId, body: input.body });
}
