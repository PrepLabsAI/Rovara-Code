// A project's secrets on the hosted core (SECRETS slice 1), served AS the signed-in person (contract: code-api project-secrets.ts; rules: core/project-secrets/control.ts):
//
//   GET    /v1/dev/projects/{project}/secrets           anyone with a role on the project   { secrets: [status per name], canEdit }: names, who set them, when. NEVER a value.
//   PUT    /v1/dev/projects/{project}/secrets/{name}    a live company owner or admin, or the project's administrator   { requestId, expectedRevision, value }  -> the name's status
//   DELETE /v1/dev/projects/{project}/secrets/{name}    the same people   { requestId, expectedRevision }  -> the name's status (the value keeps a 7 day recovery window)
//
// Rules:
//   - The company and the role are the caller's LIVE membership and project grant (the setup run's standing, read for this request), never a header, query, body or token claim; a script token never reaches this route.
//   - Anyone with no role on the project, another company's project, a missing one and a malformed name all answer the same 404 "project not found". A reader's change is 403 in fixed words.
//   - No route, in this file or anywhere, answers a stored value. The PUT body holds it once; nothing logs a body, an error says fixed words, and the answer is the status line.
//   - The audit record names the person, the project, the name and the revision, never the value; it is written before the secret changes.
import { routeNotServed, errorBody, AgentXError, WikiProjectSchema, agentXError, type AuditEvent, type AuditSink, type JsonObject, type OrgId } from "@agentx/contracts";
import { PROJECT_SECRET_WORDS, type CodeAuditAction } from "@preplabsai/rovara-code-api";
import type { BrokerRequest, BrokerResponse } from "../handler.js";
import type { TaskFlowDeps, TaskStartCaller } from "../core/task-flow/deps.js";
import { deleteProjectSecret, projectSecretsView, putProjectSecret, type ProjectSecretControlDeps } from "../core/project-secrets/control.js";
import type { RegistrySecretStore } from "../core/project-registries/company-registry-control.js";
import type { SetupRunStanding } from "./setup-run-routes.js";
import { standingMay } from "./setup-run-standing.js";

export interface HostedProjectSecretsWiring {
  /** The install's name for secrets (`agentx/<env>/...`; "production" on the legacy install). */
  env: string;
  /** The company's secret store: the company-tagged session of the CompanySecrets role. Only this route's writes and deletes are made through it. */
  secrets: RegistrySecretStore;
  /** The person's standing on the project in THIS company, read live. Throws when it cannot be read: the route then refuses in fixed words. */
  standing(personId: string, companyId: OrgId, project: string): Promise<SetupRunStanding>;
}

export interface HostedProjectSecretsInput {
  request: BrokerRequest;
  path: string;
  principal: TaskStartCaller["principal"];
  companyId: OrgId;
  flow: Pick<TaskFlowDeps, "store" | "projects">;
  wiring: HostedProjectSecretsWiring;
  audit: Pick<AuditSink, "record">;
  now: () => number;
}

const SECRETS_PATH = /^\/v1\/dev\/projects\/([^/]+)\/secrets(?:\/([^/]+))?$/u;
const PROJECT_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/u;
const NOT_FOUND = "project not found";

/** Whether this method and path is the project secrets control. */
export function isProjectSecretsPath(path: string, method: string): boolean {
  const match = SECRETS_PATH.exec(path);
  if (match === null) return false;
  return match[2] === undefined ? method === "GET" : method === "PUT" || method === "DELETE";
}

const json = (statusCode: number, value: unknown): BrokerResponse => ({ statusCode, headers: { "content-type": "application/json", "cache-control": "no-store" }, body: JSON.stringify(value) });
const errorAnswer = (error: AgentXError): BrokerResponse => json(error.statusCode, errorBody(error));

function bodyOf(request: BrokerRequest): unknown {
  if (request.body === undefined || request.body === "") return {};
  try { return JSON.parse(request.body) as unknown; } catch { throw agentXError("CONFIG_INVALID", PROJECT_SECRET_WORDS.bodyInvalid); }
}

const notFound = (): AgentXError => agentXError("NOT_FOUND", NOT_FOUND);
const unavailable = (): AgentXError => agentXError("RUNTIME_UNAVAILABLE", PROJECT_SECRET_WORDS.unavailable);

/** The project and the optional secret name from the path; a malformed one is the same 404 as a missing project. */
function targetOf(path: string): { project: string; name: string | undefined } {
  const match = SECRETS_PATH.exec(path);
  if (match === null) throw routeNotServed();
  let project: string;
  let name: string | undefined;
  try { project = decodeURIComponent(match[1]!); name = match[2] === undefined ? undefined : decodeURIComponent(match[2]); } catch { throw notFound(); }
  if (!PROJECT_NAME.test(project) || !WikiProjectSchema.safeParse(project).success) throw notFound();
  return { project, name };
}

/** The person's live standing on the project, and the project itself in this company: anyone with no role, and any missing project, read the same. */
async function admit(input: HostedProjectSecretsInput, project: string): Promise<SetupRunStanding> {
  let standing: SetupRunStanding;
  try { standing = await input.wiring.standing(input.principal.personId, input.companyId, project); } catch { throw unavailable(); }
  // Anything but a manage or view standing is no standing: read as none (never as manage).
  if (standing?.access !== "manage" && standing?.access !== "view") throw notFound();
  let latest;
  try { latest = await input.flow.projects.latest(project); } catch { throw unavailable(); }
  if (latest === undefined) throw notFound();
  return standing;
}

/** One request on the project secrets path (`isProjectSecretsPath`), after the dev routes checked the company from membership. Always answers. */
export async function routeHostedProjectSecrets(input: HostedProjectSecretsInput): Promise<BrokerResponse> {
  try {
    const { project, name } = targetOf(input.path);
    const { companyId, flow, wiring } = input;
    const personId = input.principal.personId;
    const standing = await admit(input, project);
    const deps: ProjectSecretControlDeps = {
      store: flow.store, companyId, project, env: wiring.env, secrets: wiring.secrets, now: input.now, personId, mayWrite: standingMay(standing, "project.secrets.write"), via: "form",
      record: async (action: CodeAuditAction, requestId: string, details: JsonObject) => {
        const event: AuditEvent = {
          eventId: `${action}:${companyId}:${project}:${typeof details["name"] === "string" ? details["name"] : ""}:${requestId}`, companyId, at: new Date(input.now()).toISOString(), actor: { type: "person", id: personId }, action,
          subject: { type: "project", id: project }, details,
        };
        await input.audit.record(event);
      },
    };
    if (name === undefined) return json(200, await projectSecretsView(deps));
    switch (input.request.method) {
      case "PUT": return json(200, await putProjectSecret(deps, name, () => bodyOf(input.request)));
      case "DELETE": return json(200, await deleteProjectSecret(deps, name, () => bodyOf(input.request)));
      default: throw routeNotServed();
    }
  } catch (error) {
    if (error instanceof AgentXError) return errorAnswer(error.code === "PROJECT_NOT_FOUND" ? notFound() : error);
    return errorAnswer(unavailable());
  }
}
