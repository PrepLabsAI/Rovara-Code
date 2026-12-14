// The Get ready session's routes (SESSION-1), next to ENVREC's, under `/v1/dev/projects/{project}/environment/session`:
//   POST ...            start the run (`{requestId, repos?}`): 202 started, 200 a repeat of the request id. Pins each repository's head (one host call each); NEVER scans in the request.
//   GET  ...?task=<id>  ONE read of a run (the current or last one without `task`): to-dos, per-repository draft and readiness, asks, cost. Any member who may use the project.
//   POST .../stop       stop the running run (`{requestId}`).
//   POST .../skip       keep the person's choice to go on without a package token for one repository (`{repo, skipped}`).
//   GET  .../journal    the commands the run ran, redacted, with the last 4 KiB of each one's output (`?after=<n>`): the read-only Terminal.
// Who: the same people who may Save an Environment (a live company owner or admin, or the project's administrator) start and stop; any other member reads. Another company's person, a missing project and a
// malformed name all answer the same 404. The run is a `setup_agent` task, so its start goes through the task flow (the admission, the open-workspace limits and the audit row in the start's own transaction).
import { AgentXError, INDEX_EXPIRY_ATTRIBUTE, RUN_MESSAGE_WORDS, SessionMessageSchema, agentSessionKey, agentXError, cleanSessionName, errorBody, when, type AuditSink, type OrgId, type TransactItem } from "@agentx/contracts";
import { createHash } from "node:crypto";
import type { BrokerRequest, BrokerResponse } from "../handler.js";
import type { TaskFlowDeps, TaskStartCaller } from "../core/task-flow/deps.js";
import { startTask } from "../core/task-flow/start.js";
import { cancelTask } from "../core/task-flow/cancel.js";
import { readSetupJournal } from "../core/environment/journal.js";
import { listHostAsks } from "../core/environment/host-ask.js";
import { EnvironmentSessionSkipRequestSchema, EnvironmentSessionStopRequestSchema } from "@preplabsai/rovara-code-api";
import { startIdempotencyKey } from "../core/task-flow/keys.js";
import { developerIdOf } from "../core/sessions/create.js";
import { livePersonLabel } from "../core/sessions/live-steer.js";
import { carryItems } from "../core/environment/session-carry.js";
import { setTokenSkip } from "../core/environment/session-skip.js";
import { readEnvironmentSession, startEnvironmentSession, stopEnvironmentSession, SESSION_LIMITS, type EnvironmentSessionDeps } from "../core/environment/session.js";
import type { SessionRepositories } from "../aws/environment-session-wiring.js";
import { sessionHeads } from "../aws/environment-session-wiring.js";
import { SETUP_RUN_NOT_ALLOWED, SETUP_RUN_UNREADABLE, auditEvent, standingOf, type HostedSetupRunInput, type HostedSetupRunWiring, type SetupRunBasis } from "./standing.js";

export interface HostedSessionWiring {
  repositories: SessionRepositories;
  /** The digest of the machine image the proof runs on now, or undefined when the install names none. */
  image?: (() => Promise<string | undefined> | string | undefined) | undefined;
}

export interface HostedSessionInput {
  request: BrokerRequest;
  /** The request's path without its query. */
  path: string;
  principal: TaskStartCaller["principal"];
  client?: string | undefined;
  companyId: OrgId;
  flow: TaskFlowDeps;
  /** The setup run's own wiring: the person's standing on the project (read live). */
  wiring: HostedSetupRunWiring;
  session: HostedSessionWiring;
  audit: AuditSink;
  now: () => number;
  log?: ((entry: Record<string, unknown>) => void) | undefined;
}

const SESSION_PATH = /^\/v1\/dev\/projects\/([A-Za-z0-9][A-Za-z0-9._-]{0,99})\/environment\/session(?:\/(stop|journal|skip))?$/u;
const PROJECT_NOT_FOUND = "project not found";
export const isEnvironmentSessionPath = (path: string, method: string): boolean => {
  const match = SESSION_PATH.exec(path);
  return match !== null && (match[2] === undefined ? method === "GET" || method === "POST" : match[2] === "stop" || match[2] === "skip" ? method === "POST" : method === "GET");
};

/** The run's services plan door (Get ready local AWS), or nothing for an install with no test environment. */
function servicesPlanOf(flow: Pick<TaskFlowDeps, "testEnvironment">): Pick<EnvironmentSessionDeps, "testServices"> {
  const environment = flow.testEnvironment;
  if (environment?.getReadyServices === undefined) return {};
  return { testServices: (project, definition, repos) => environment.getReadyServices!({ project, definition, repos }) };
}

/** The start, the stop and the skip are for the people who may save; a read is for any member. */
const changesThings = (tail: string | undefined, method: string): boolean => tail === "stop" || tail === "skip" || (tail === undefined && method === "POST");

const json = (statusCode: number, value: unknown): BrokerResponse => ({ statusCode, headers: { "content-type": "application/json", "cache-control": "no-store" }, body: JSON.stringify(value) });
const bodyOf = (request: BrokerRequest): unknown => {
  if (request.body === undefined || request.body === "") return {};
  try { return JSON.parse(request.body) as unknown; } catch { throw agentXError("CONFIG_INVALID", "the request body is not JSON"); }
};
const queryOf = (request: BrokerRequest): URLSearchParams => new URLSearchParams(request.path.split("?")[1] ?? "");

export async function routeHostedEnvironmentSession(input: HostedSessionInput): Promise<BrokerResponse> {
  try {
    const match = SESSION_PATH.exec(input.path);
    if (match === null) throw agentXError("NOT_FOUND", PROJECT_NOT_FOUND);
    const project = match[1]!;
    const tail = match[2];
    const { flow, companyId } = input;
    const setupInput = { ...input, session: undefined } as unknown as HostedSetupRunInput;
    let standing: Awaited<ReturnType<typeof standingOf>>;
    try { standing = await standingOf(setupInput, project); } catch (error) { if (error instanceof AgentXError) throw error; throw agentXError("RUNTIME_UNAVAILABLE", SETUP_RUN_UNREADABLE); }
    if (standing.access === "none") throw agentXError("NOT_FOUND", PROJECT_NOT_FOUND);
    if (changesThings(tail, input.request.method) && standing.access !== "manage") throw agentXError("FORBIDDEN", SETUP_RUN_NOT_ALLOWED);
    const basis = (standing as { basis: SetupRunBasis }).basis;
    const deps: EnvironmentSessionDeps = {
      store: flow.store, companyId, now: input.now,
      async latest(name) { const found = await flow.projects.latest(name); return found === undefined ? undefined : { revision: found.definition.revision, definition: found.definition }; },
      async requireNewWork(name) { if ((await flow.projects.latest(name))?.archived === true) throw agentXError("PROJECT_ARCHIVED", "This project is archived. Restore it to start new work."); },
      earlier: async (requestId) => { const found = await flow.store.get(startIdempotencyKey(developerIdOf(input.principal), requestId)); return typeof found?.["taskId"] === "string" ? found["taskId"] : undefined; },
      heads: (name) => sessionHeads(input.session.repositories, companyId, name),
      image: input.session.image, sender: livePersonLabel(developerIdOf(input.principal)),
      // GET READY LOCAL AWS: the services plan each repository's test check runs against, pinned now; absent when the install has no test environment.
      ...servicesPlanOf(flow),
      stopperName: async (by) => input.wiring.displayName?.(by),
      starter: {
        async start(request) {
          const rerun = request.environment.reason === "again";
          const setupDeps: TaskFlowDeps = {
            ...flow,
            access: {
              ...flow.access,
              async checkStart(principal, name) {
                if (principal.companyId !== companyId) return { allowed: false, code: "FORBIDDEN", message: SETUP_RUN_NOT_ALLOWED };
                let now: Awaited<ReturnType<typeof standingOf>>;
                try { now = await input.wiring.standing(principal.personId, companyId, name); } catch { return { allowed: false, code: "RUNTIME_UNAVAILABLE", message: SETUP_RUN_UNREADABLE }; }
                return now?.access === "manage" ? { allowed: true } : { allowed: false, code: "FORBIDDEN", message: SETUP_RUN_NOT_ALLOWED };
              },
            },
            startExtras: (extras) => {
              const own = flow.startExtras?.(extras);
              const event = auditEvent(setupInput, rerun ? "setup_run.rerun_started" : "setup_run.started", `setup_run.started:${extras.taskId}`, request.project, basis, { requestId: request.requestId, taskId: extras.taskId });
              // A Continue's kept rows are copied under the new task, and a note is kept as the person's message, in this same transaction (nothing is kept for a start that does not commit).
              const kept = carryItems({ orgId: companyId, project: request.project, taskId: extras.taskId }, request.carried, input.now());
              const note = request.environment.note === undefined ? [] : noteItems(companyId, own?.sessionId, input, request.environment.note.text);
              return { ...(own ?? {}), items: [...(own?.items ?? []), ...input.audit.stage(event), ...kept, ...note] };
            },
          };
          const caller: TaskStartCaller = { principal: input.principal, client: input.client ?? "app", origin: "app" };
          const started = await startTask(setupDeps, caller, { requestId: request.requestId, project: request.project, instructions: request.text, title: `Get ${request.project} ready` }, { setupAgent: { limits: { ...SESSION_LIMITS }, seenTaskId: request.seenTaskId, environment: request.environment } });
          return { taskId: started.task.taskId, duplicate: started.duplicate };
        },
        async cancel(request) { await cancelTask(flow, request.taskId); },
      },
    };
    if (tail === undefined && input.request.method === "POST") { const started = await startEnvironmentSession(deps, project, bodyOf(input.request)); return json(started.status, started.started); }
    if (tail === undefined) return json(200, await readEnvironmentSession(deps, project, taskParam(input.request)));
    if (tail === "skip") return json(200, await skipOf(input, project));
    if (tail === "stop") { await auditStop(input, setupInput, project, basis); const stopped = await stopEnvironmentSession(deps, project, bodyOf(input.request), input.principal.personId); return json(stopped.status, stopped.view); }
    return json(200, await journalOf(input, deps, project));
  } catch (error) {
    if (error instanceof AgentXError) return json(error.statusCode, errorBody(error));
    return json(503, errorBody(agentXError("RUNTIME_UNAVAILABLE", "Getting ready is unavailable. Try again in a moment.")));
  }
}

/** What the person typed with the press, kept in the session as their message (delivered with the first prompt), so the session's log shows what Rovara was told. Nothing when the install has no session for the run. */
function noteItems(companyId: OrgId, sessionId: string | undefined, input: HostedSessionInput, text: string): TransactItem[] {
  if (sessionId === undefined) return [];
  const at = new Date(input.now()).toISOString();
  const messageId = `msg_${createHash("sha256").update(`${sessionId}\u0000note`, "utf8").digest("hex").slice(0, 20)}`;
  const message = SessionMessageSchema.parse({
    messageId, sessionId, kind: "steer", source: "app", author: { developerId: developerIdOf(input.principal), name: cleanSessionName(input.principal.displayName ?? "") ?? "A project administrator" }, text, createdAt: at, rev: 1,
    delivery: { state: "delivered", at, reason: RUN_MESSAGE_WORDS.withFirstPrompt },
  });
  return [{ kind: "put", item: { ...agentSessionKey(companyId, sessionId, `MESSAGE#${messageId}`), entityType: "AGENT_SESSION_MESSAGE", orgId: companyId, ...(JSON.parse(JSON.stringify(message)) as object), [INDEX_EXPIRY_ATTRIBUTE]: Math.floor(input.now() / 1000) + 400 * 86_400 }, condition: when.absent() }];
}

function taskParam(request: BrokerRequest): string | undefined {
  const task = queryOf(request).get("task");
  if (task === null) return undefined;
  if (!/^[A-Za-z0-9_-]{1,100}$/u.test(task)) throw agentXError("CONFIG_INVALID", "task: a run id");
  return task;
}

/** The journal of the run (the named one, else the current), and where each address it asked for stands. Rows of another run, project or company are never read. */
async function journalOf(input: HostedSessionInput, deps: EnvironmentSessionDeps, project: string): Promise<unknown> {
  const after = Number(queryOf(input.request).get("after") ?? "0");
  if (!Number.isInteger(after) || after < 0 || after > 400) throw agentXError("CONFIG_INVALID", "after: a journal position");
  const run = await readEnvironmentSession(deps, project, taskParam(input.request));
  if (run.taskId === undefined) return { entries: [], hosts: [] };
  const scope = { orgId: input.companyId, project, taskId: run.taskId };
  const entries = await readSetupJournal({ store: input.flow.store }, scope, after);
  const asks = (await listHostAsks({ store: input.flow.store, now: input.now }, input.companyId, project, ["open", "approved", "refused"])).filter((ask) => ask.taskId === run.taskId).slice(0, 20);
  return { entries, hosts: asks.map((ask) => ({ host: ask.host, state: ask.state })) };
}

/** `POST .../session/skip {repo, skipped}`: the person's choice to go on without a package token for one repository (kept, so a reload shows it). Same people as Continue (the route's `manage` check above). */
async function skipOf(input: HostedSessionInput, project: string): Promise<{ repo: string; skipped: boolean }> {
  const body = EnvironmentSessionSkipRequestSchema.safeParse(bodyOf(input.request));
  if (!body.success) throw agentXError("CONFIG_INVALID", `${body.error.issues[0]?.path.join(".") || "body"}: ${body.error.issues[0]?.message ?? "invalid"}`);
  return setTokenSkip({ store: input.flow.store, now: input.now }, { orgId: input.companyId, project }, { ...body.data, by: input.principal.personId });
}

/** Stop is audited first, as the old route's was: nothing is stopped when the record cannot be written. */
async function auditStop(input: HostedSessionInput, setupInput: HostedSetupRunInput, project: string, basis: SetupRunBasis): Promise<void> {
  const body = EnvironmentSessionStopRequestSchema.safeParse(bodyOf(input.request));
  if (!body.success) return;
  const event = auditEvent(setupInput, "setup_run.stop_requested", `setup_run.stop:${input.companyId}:${project}:${input.principal.personId}:${body.data.requestId}`, project, basis, { requestId: body.data.requestId });
  try { await input.audit.record(event); } catch { throw agentXError("AUDIT_UNAVAILABLE", "The record of this change could not be written, so nothing was done. Try again."); }
}
