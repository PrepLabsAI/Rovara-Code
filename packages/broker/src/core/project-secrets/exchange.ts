// The exchange the worker calls at `prepare` (POST .../operations/<id>/project-secrets), SECRETS slice 1. The worker names the secrets a setup line asked for; the broker decides everything else:
//   - the install serves project secrets at all, and the request carries the operation's repository grant (signed, bound to this workspace, operation and project, short-lived);
//   - the operation is this company's workspace's ACTIVE PREPARE at the workspace's own fence, and it is a whole one: not read-only (a Get ready session's clone-only run, whose commands an AI writes, gets nothing) and with
//     no pull request checked out (the code of an unmerged branch never receives a secret). No other kind of operation (a task, a publication, a review) ever receives one;
//   - the names asked for are only names that a PERSON-WRITTEN setup line of the Environment this workspace PINNED declares (`secrets` on a line whose source is `person`), read again here from the pinned revisions
//     (immutable), never from the request: a name outside that set refuses the whole request;
//   - a preparation asks a few times at most (a counter on the operation, added to with a condition): the worker asks once;
//   - every release is AUDITED before the values leave (who: the run's requester, when, which project and names, which operation; never a value). A release that cannot be recorded is refused;
//   - the answer holds the values it has and the names that are not set (`missing`): the worker stops the line that needs a missing one, with fixed words, before running anything.
// Nothing here logs a value, and the log line names the project, the count and the operation only.
import { randomUUID } from "node:crypto";
import { ProjectSecretsRequestSchema, agentXError, change, when, type AuditEvent, type DocumentStore, type OrgId } from "@agentx/contracts";
import { PROJECT_SECRET_AUDIT } from "@preplabsai/rovara-code-api";
import type { RepositoryGrantService } from "../../repository-access.js";
import type { BrokerRequest, BrokerResponse } from "../../handler.js";
import { secretNamesOfLine } from "../environment/derive.js";
import { readPinnedRevision } from "../environment/store.js";
import type { TaskFlowDeps } from "../task-flow/deps.js";
import { locateWorkspace } from "../task-flow/workspace-location.js";

/** The worker asks once; a few more cover a retry of the request itself. */
export const PROJECT_SECRET_REQUESTS_MAX_PER_OPERATION = 4;
const LIVE_STATUSES = new Set(["ACCEPTED", "DISPATCHING", "RUNNING"]);
export const PROJECT_SECRETS_NOT_AVAILABLE = "Project secrets are not set up for this install.";
const unavailable = () => agentXError("RUNTIME_UNAVAILABLE", "Rovara could not get the project's secrets");
const notCovered = (): never => { throw agentXError("FORBIDDEN", "project secrets grant does not cover this request"); };

export interface ProjectSecretsOperation {
  kind: string; status: string; readOnly: boolean; hasCheckout: boolean; fence: number | undefined; projectName: string; requesterId?: string | undefined;
  environmentPin: ReadonlyArray<{ repo: string; state: string; revision?: number; digest?: string }> | undefined;
  workspace: { status: string; activeOperationId: string | null; fence: number | undefined };
}

export interface ProjectSecretsExchangeContext {
  companyId: OrgId;
  /** The reader of a value (the store's one reader); absent: the install serves none. */
  read: ((orgId: OrgId, project: string, name: string) => Promise<string | undefined>) | undefined;
  /** Verifies the grant's signature and expiry and returns what it is bound to. Throws FORBIDDEN. */
  inspectGrant(grant: string): { workspaceId: string; operationId: string; projectName?: string };
  readOperation(workspaceId: string, operationId: string): Promise<ProjectSecretsOperation>;
  /** The names a person-written setup line of each pinned revision declares (the pins' own, immutable revisions). */
  declaredNames(project: string, pins: NonNullable<ProjectSecretsOperation["environmentPin"]>): Promise<ReadonlySet<string>>;
  /** Counts one request against the operation, atomically: false once it has had PROJECT_SECRET_REQUESTS_MAX_PER_OPERATION. */
  countRequest(workspaceId: string, operationId: string): Promise<boolean>;
  audit: { record(event: AuditEvent): Promise<void> };
  newId?: () => string;
  now?: () => Date;
  log?: ((event: Record<string, unknown>) => void) | undefined;
}

function requireRunningWholePrepare(operation: ProjectSecretsOperation, operationId: string): void {
  if (operation.kind !== "prepare" || operation.readOnly || operation.hasCheckout || !LIVE_STATUSES.has(operation.status) || operation.workspace.status !== "PREPARING" || operation.workspace.activeOperationId !== operationId
    || operation.fence === undefined || operation.fence !== operation.workspace.fence) {
    throw agentXError("FORBIDDEN", "project secrets are given to a running preparation of the project's own code only");
  }
}

/** The values that are set and the names that are not. A store fault is one fixed sentence. */
async function readNames(context: ProjectSecretsExchangeContext, project: string, names: readonly string[]): Promise<{ values: Record<string, string>; missing: string[] }> {
  const values: Record<string, string> = {};
  const missing: string[] = [];
  for (const name of names) {
    let value: string | undefined;
    try { value = await context.read?.(context.companyId, project, name); } catch { throw unavailable(); }
    if (value === undefined) missing.push(name); else values[name] = value;
  }
  return { values, missing };
}

/** Recorded before anything leaves; the record names the secrets, never a value. A release that cannot be recorded is refused. */
async function recordRelease(context: ProjectSecretsExchangeContext, operation: ProjectSecretsOperation, input: { workspaceId: string; operationId: string }, released: { values: Record<string, string>; missing: string[] }): Promise<void> {
  try {
    await context.audit.record({
      eventId: (context.newId ?? randomUUID)(), companyId: context.companyId, at: (context.now ?? (() => new Date()))().toISOString(),
      actor: operation.requesterId === undefined ? { type: "system", id: "prepare" } : { type: "person", id: operation.requesterId },
      action: PROJECT_SECRET_AUDIT.used, subject: { type: "project", id: operation.projectName },
      details: { project: operation.projectName, names: Object.keys(released.values), ...(released.missing.length === 0 ? {} : { missing: released.missing }), workspaceId: input.workspaceId, operationId: input.operationId },
    });
  } catch { throw unavailable(); }
}

export async function exchangeProjectSecretsCore(context: ProjectSecretsExchangeContext, input: { grant: string | undefined; workspaceId: string; operationId: string; body: unknown }): Promise<{ values: Record<string, string>; missing: string[] }> {
  if (context.read === undefined) throw agentXError("FORBIDDEN", PROJECT_SECRETS_NOT_AVAILABLE);
  if (!input.grant) throw agentXError("FORBIDDEN", "repository grant is required");
  const request = ProjectSecretsRequestSchema.safeParse(input.body);
  if (!request.success) throw agentXError("CONFIG_INVALID", "project secrets request is invalid");
  const claims = context.inspectGrant(input.grant);
  if (claims.workspaceId !== input.workspaceId || claims.operationId !== input.operationId) return notCovered();
  const operation = await context.readOperation(input.workspaceId, input.operationId);
  requireRunningWholePrepare(operation, input.operationId);
  if (claims.projectName !== undefined && claims.projectName !== operation.projectName) return notCovered();
  if (operation.projectName === "" || operation.environmentPin === undefined) return notCovered();
  const declared = await context.declaredNames(operation.projectName, operation.environmentPin).catch(() => { throw unavailable(); });
  const names = [...new Set(request.data.names)];
  if (names.some((name) => !declared.has(name))) return notCovered();
  if (!(await context.countRequest(input.workspaceId, input.operationId))) throw agentXError("FORBIDDEN", "project secrets were already given for this preparation");
  const { values, missing } = await readNames(context, operation.projectName, names);
  await recordRelease(context, operation, input, { values, missing });
  context.log?.({ component: "callbacks", event: "project_secrets.released", project: operation.projectName, count: Object.keys(values).length, missing: missing.length, workspaceId: input.workspaceId, operationId: input.operationId });
  return { values, missing };
}

const word = (value: unknown): string => (typeof value === "string" ? value : "");
const number = (value: unknown): number | undefined => (typeof value === "number" && Number.isInteger(value) ? value : undefined);
const object = (value: unknown): Record<string, unknown> => (typeof value === "object" && value !== null ? value as Record<string, unknown> : {});

export function projectSecretsExchangeContext(input: {
  companyId: OrgId; store: Pick<DocumentStore, "get" | "update">; read: ProjectSecretsExchangeContext["read"];
  inspectGrant: ProjectSecretsExchangeContext["inspectGrant"]; audit: ProjectSecretsExchangeContext["audit"]; now?: (() => Date) | undefined; log?: ProjectSecretsExchangeContext["log"];
}): ProjectSecretsExchangeContext {
  const { companyId, store } = input;
  return {
    companyId, read: input.read, audit: input.audit, inspectGrant: input.inspectGrant,
    async readOperation(workspaceId, operationId) {
      const location = await locateWorkspace({ store, companyId }, workspaceId);
      if (location === undefined) throw agentXError("NOT_FOUND", "no such operation");
      const workspace = location.workspace;
      const operation = await store.get(location.operationKey(operationId));
      if (operation === undefined || (operation["companyId"] !== undefined && operation["companyId"] !== companyId)) throw agentXError("NOT_FOUND", "no such operation");
      const active = workspace["activeOperationId"];
      const requesterId = object(operation["requester"])["personId"];
      const payload = object(object(operation["dispatch"])["payload"]);
      const pins = workspace["environmentPin"];
      return {
        ...(typeof requesterId === "string" ? { requesterId } : {}),
        kind: word(operation["kind"]), status: word(operation["status"]), readOnly: payload["readOnly"] === true, hasCheckout: payload["checkout"] !== undefined, fence: number(operation["fence"]), projectName: word(workspace["projectName"]),
        environmentPin: Array.isArray(pins) ? pins.map(object).map((pin) => ({ repo: word(pin["repo"]), state: word(pin["state"]), ...(number(pin["revision"]) === undefined ? {} : { revision: number(pin["revision"])! }), ...(typeof pin["digest"] === "string" ? { digest: pin["digest"] } : {}) })) : undefined,
        workspace: { status: word(workspace["status"]), activeOperationId: typeof active === "string" ? active : null, fence: number(workspace["fence"]) },
      };
    },
    async declaredNames(project, pins) {
      const names = new Set<string>();
      for (const pin of pins) {
        if (pin.state !== "set_up" || pin.revision === undefined || pin.digest === undefined || pin.repo === "") continue;
        const revision = await readPinnedRevision(store, companyId, project, pin.repo, pin.revision, pin.digest);
        for (const line of revision?.install ?? []) for (const name of secretNamesOfLine(line)) names.add(name);
      }
      return names;
    },
    async countRequest(workspaceId, operationId) {
      const location = await locateWorkspace({ store, companyId }, workspaceId);
      if (location === undefined) return false;
      const written = await store.update({
        key: location.operationKey(operationId), ops: [change.add("projectSecretCount", 1)],
        condition: when.and(when.present(), when.or(when.notExists("projectSecretCount"), when.lt("projectSecretCount", PROJECT_SECRET_REQUESTS_MAX_PER_OPERATION))),
      });
      return written.applied;
    },
    ...(input.now === undefined ? {} : { now: input.now }),
    ...(input.log === undefined ? {} : { log: input.log }),
  };
}

/** The route's whole answer: the exchange over this company's flow, the operation's grant as the proof, and no cache on the answer (it holds values). */
export async function projectSecretsRoute(flow: Pick<TaskFlowDeps, "companyId" | "store" | "audit" | "now" | "log"> & { projectSecrets?: { read: NonNullable<ProjectSecretsExchangeContext["read"]> } | undefined }, grants: Pick<RepositoryGrantService, "inspect">, request: BrokerRequest, workspaceId: string, operationId: string, body: unknown): Promise<BrokerResponse> {
  const context = projectSecretsExchangeContext({ companyId: flow.companyId, store: flow.store, read: flow.projectSecrets?.read, inspectGrant: (grant) => grants.inspect(grant), audit: flow.audit, now: flow.now, log: flow.log });
  const answer = await exchangeProjectSecretsCore(context, { grant: request.headers["x-agentx-repository-grant"], workspaceId, operationId, body });
  return { statusCode: 200, headers: { "content-type": "application/json", "cache-control": "no-store" }, body: JSON.stringify(answer) };
}
