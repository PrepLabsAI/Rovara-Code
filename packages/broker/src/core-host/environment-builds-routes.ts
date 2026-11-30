// `GET|POST /v1/dev/projects/{project}/environment/builds` (SAVE): the project's saved machines, and Rebuild now.
//   GET   any member who may use the project: the builds, newest first, in fixed words (core/environment/builds.ts). The install's saved-machines switch off, or the project's own setting off: `enabled: false`
//         and no builds (a plain answer, never a made-up build).
//   POST  `{requestId}`: Rebuild now, for the same people who may Save an Environment (a live company owner or admin, or the project's administrator). It is the saved-image registry's own Reset (a rebuild is queued
//         now, unless one waits or runs, or one was pressed in the last 15 minutes); the answer names which. The same press sent again answers `queued`.
// Another company's person, a missing project and a malformed name all answer the same 404.
import { AgentXError, agentXError, errorBody, type AuditSink, type DocumentStore, type OrgId } from "@agentx/contracts";
import { ENVIRONMENT_BUILD_WORDS, EnvironmentBuildStartRequestSchema, EnvironmentBuildStartedSchema, EnvironmentBuildsSchema } from "@preplabsai/rovara-code-api";
import type { BrokerRequest, BrokerResponse } from "../handler.js";
import { buildsOf, rebuildNow } from "../core/environment/builds.js";
import type { SavedEnvDeps } from "../core/test-env/saved-env.js";
import { documentSavedEnvStore } from "../core/test-env/saved-env-store.js";
import { SETUP_RUN_NOT_ALLOWED, SETUP_RUN_UNREADABLE, type HostedSetupRunWiring } from "./setup-run-routes.js";

export interface HostedBuildsWiring {
  /** The install's saved-environments switch. */
  enabled: boolean;
  /** The registry's full dependencies (they start a queued rebuild); absent where the install cannot build a saved image: Rebuild now is then not served. */
  deps?: (() => SavedEnvDeps | undefined) | undefined;
}

export interface HostedBuildsInput {
  request: BrokerRequest;
  path: string;
  personId: string;
  companyId: OrgId;
  store: DocumentStore;
  audit: AuditSink;
  wiring: Pick<HostedSetupRunWiring, "standing">;
  builds: HostedBuildsWiring;
  now: () => number;
}

const BUILDS_PATH = /^\/v1\/dev\/projects\/([A-Za-z0-9][A-Za-z0-9._-]{0,99})\/environment\/builds$/u;
const PROJECT_NOT_FOUND = "project not found";
export const isEnvironmentBuildsPath = (path: string, method: string): boolean => (method === "GET" || method === "POST") && BUILDS_PATH.test(path);

const json = (statusCode: number, value: unknown): BrokerResponse => ({ statusCode, headers: { "content-type": "application/json", "cache-control": "no-store" }, body: JSON.stringify(value) });

export async function routeHostedEnvironmentBuilds(input: HostedBuildsInput): Promise<BrokerResponse> {
  try {
    const project = BUILDS_PATH.exec(input.path)?.[1];
    if (project === undefined) throw agentXError("NOT_FOUND", PROJECT_NOT_FOUND);
    let standing: Awaited<ReturnType<HostedSetupRunWiring["standing"]>>;
    try { standing = await input.wiring.standing(input.personId, input.companyId, project); } catch { throw agentXError("RUNTIME_UNAVAILABLE", SETUP_RUN_UNREADABLE); }
    if (standing.access !== "manage" && standing.access !== "view") throw agentXError("NOT_FOUND", PROJECT_NOT_FOUND);
    const may = standing.access === "manage";
    const ids = { orgId: input.companyId, projectId: project };
    if (input.request.method === "POST") return await start(input, ids, may);
    const store = documentSavedEnvStore({ store: input.store, audit: input.audit });
    const state = input.builds.enabled ? await store.get(ids.orgId, ids.projectId) : undefined;
    return json(200, EnvironmentBuildsSchema.parse(buildsOf(state, input.now(), may && input.builds.enabled, input.builds.enabled && state?.enabled !== false)));
  } catch (error) {
    if (error instanceof AgentXError) return json(error.statusCode, errorBody(error));
    return json(503, errorBody(agentXError("RUNTIME_UNAVAILABLE", "The saved machines are unavailable. Try again in a moment.")));
  }
}

async function start(input: HostedBuildsInput, ids: { orgId: string; projectId: string }, may: boolean): Promise<BrokerResponse> {
  if (!may) throw agentXError("FORBIDDEN", SETUP_RUN_NOT_ALLOWED);
  let body: unknown;
  try { body = input.request.body === undefined || input.request.body === "" ? {} : JSON.parse(input.request.body); } catch { throw agentXError("CONFIG_INVALID", "the request body is not JSON"); }
  const parsed = EnvironmentBuildStartRequestSchema.safeParse(body);
  if (!parsed.success) throw agentXError("CONFIG_INVALID", `${parsed.error.issues[0]?.path.join(".") || "body"}: ${parsed.error.issues[0]?.message ?? "invalid"}`);
  const deps = input.builds.enabled ? input.builds.deps?.() : undefined;
  if (deps === undefined) throw agentXError("NOT_FOUND", ENVIRONMENT_BUILD_WORDS.off);
  const rebuilt = await rebuildNow(deps, ids, input.personId, parsed.data.requestId);
  if (!rebuilt.ok) throw agentXError(rebuilt.reason === "disabled" ? "NOT_FOUND" : "CHANGE_STALE", rebuilt.reason === "disabled" ? ENVIRONMENT_BUILD_WORDS.off : "The saved machines changed while you pressed. Try again.");
  return json(200, EnvironmentBuildStartedSchema.parse({ status: rebuilt.status, builds: rebuilt.builds }));
}
