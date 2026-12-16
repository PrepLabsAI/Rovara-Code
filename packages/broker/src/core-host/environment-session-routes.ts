// The Get ready session's routes (SESSION-1), next to ENVREC's, under `/v1/dev/projects/{project}/environment/session`:
//   POST ...            start the run (`{requestId, repos?}`): 202 started, 200 a repeat of the request id. Pins each repository's head (one host call each); NEVER scans in the request.
//   GET  ...?task=<id>  ONE read of a run (the current or last one without `task`): to-dos, per-repository draft and readiness, asks, cost. Any member who may use the project.
//   POST .../stop       stop the running run (`{requestId}`).
//   POST .../skip       keep the person's choice to go on without a package token for one repository (`{repo, skipped}`).
//   GET  .../journal    the commands the run ran, redacted, with the last 4 KiB of each one's output (`?after=<n>`): the read-only Terminal.
// Who: the same people who may Save an Environment (a live company owner or admin, or the project's administrator) start and stop; any other member reads. Another company's person, a missing project and a
// malformed name all answer the same 404. The run is a `setup_agent` task, so its start goes through the task flow (the admission, the open-workspace limits and the audit row in the start's own transaction).
import { AgentXError, INDEX_EXPIRY_ATTRIBUTE, RUN_MESSAGE_WORDS, SessionMessageSchema, agentSessionKey, agentXError, cleanSessionName, errorBody, when, type AuditSink, type JsonValue, type OrgId, type TransactItem } from "@agentx/contracts";
import { createHash } from "node:crypto";
import type { BrokerRequest, BrokerResponse } from "../handler.js";
import type { TaskFlowDeps, TaskStartCaller } from "../core/task-flow/deps.js";
import { startTask, type SetupAgentStart } from "../core/task-flow/start.js";
import { cancelWaitingOnStop, QueuedEntryBlocked } from "../core/task-flow/task-queue.js";
import { readTask } from "../core/task-flow/reads.js";
import { readState, SETUP_AGENT_BUSY } from "../core/environment/run-state.js";
import type { QueuedSetupRun } from "../core/environment/queued-run.js";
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

/** What the start of a Get ready run needs of the host: the company's live standing rule, the audit record and the clock. The route and the line's later start of a queued run both use it. */
export interface SetupStartHost { companyId: OrgId; flow: TaskFlowDeps; wiring: Pick<HostedSetupRunWiring, "standing">; audit: AuditSink; now: () => number }

/** The request a Get ready run is started with (the same for the press and for the line's later start of it). */
const setupRequestOf = (run: QueuedSetupRun) => ({ requestId: run.requestId, project: run.project, instructions: run.text, title: `Get ${run.project} ready` });
const setupAgentOf = (run: QueuedSetupRun, seenTaskId: string | undefined): SetupAgentStart => ({ limits: { ...SESSION_LIMITS }, seenTaskId, environment: run.environment });

/**
 * The flow a Get ready run starts under: the person must still manage the project (read live at the start, so a run that waited in line is checked again when it starts), and the start's own transaction also carries the audit row,
 * the rows a Continue keeps and the person's note.
 */
function setupRunDeps(host: SetupStartHost, principal: TaskStartCaller["principal"], run: QueuedSetupRun, fromLine = false): TaskFlowDeps {
  const { flow, companyId } = host;
  const actor = { companyId, now: host.now, principal };
  return {
    ...flow,
    access: {
      ...flow.access,
      async checkStart(who, name) {
        if (who.companyId !== companyId) return { allowed: false, code: "FORBIDDEN", message: SETUP_RUN_NOT_ALLOWED };
        let now: Awaited<ReturnType<HostedSetupRunWiring["standing"]>>;
        try { now = await host.wiring.standing(who.personId, companyId, name); } catch {
          // A run waiting in line whose standing cannot be read just now keeps its place and is tried again without holding up the entries behind it (`QueuedEntryBlocked`, thrown before any write); only a real "no access" stops it. A press is refused in words, as before.
          if (fromLine) throw new QueuedEntryBlocked(SETUP_RUN_UNREADABLE);
          return { allowed: false, code: "RUNTIME_UNAVAILABLE", message: SETUP_RUN_UNREADABLE };
        }
        return now?.access === "manage" ? { allowed: true } : { allowed: false, code: "FORBIDDEN", message: SETUP_RUN_NOT_ALLOWED };
      },
    },
    startExtras: (extras) => {
      const own = flow.startExtras?.(extras);
      const event = auditEvent(actor, run.rerun ? "setup_run.rerun_started" : "setup_run.started", `setup_run.started:${extras.taskId}`, run.project, run.basis, { requestId: run.requestId, taskId: extras.taskId });
      // A Continue's kept rows are copied under the new task, and a note is kept as the person's message, in this same transaction (nothing is kept for a start that does not commit).
      const kept = carryItems({ orgId: companyId, project: run.project, taskId: extras.taskId }, run.carried, host.now());
      const note = run.environment.note === undefined ? [] : noteItems(companyId, own?.sessionId, actor, run.environment.note.text);
      return { ...(own ?? {}), items: [...(own?.items ?? []), ...host.audit.stage(event), ...kept, ...note] };
    },
  };
}

/**
 * The start of a Get ready run that waited in line (`TaskFlowDeps.queuedSetupStart`): the same start the press makes, now that a place is free. The project's pointer is read again (a run of the project that is going now stops this one with
 * the reason in words), and the person's standing is checked live by the start itself. Anything that cannot start stops the run with its reason, as a task's does; it never starts over a limit.
 */
export function queuedSetupStarterOf(host: SetupStartHost): NonNullable<TaskFlowDeps["queuedSetupStart"]> {
  return async (caller, _value, { fromQueue, setup }) => {
    const run = queuedRunOf(setup);
    const state = await readState({ store: host.flow.store, companyId: host.companyId, now: host.now }, run.project, 0);
    // Another run of the project is going: this one keeps its place without holding up the entries behind it (`QueuedEntryBlocked`); it starts when that run ends and gives its place back.
    if (state.view.status === "running") throw new QueuedEntryBlocked(SETUP_AGENT_BUSY);
    return startTask(setupRunDeps(host, caller.principal, run, true), caller, setupRequestOf(run), { setupAgent: setupAgentOf(run, state.pointer?.taskId), fromQueue });
  };
}


/** What a line entry kept, read back; an entry that does not read is stopped with a sentence, never started. */
function queuedRunOf(setup: JsonValue): QueuedSetupRun {
  const run = setup as Partial<QueuedSetupRun> | null;
  if (run === null || typeof run !== "object" || typeof run.requestId !== "string" || typeof run.project !== "string" || typeof run.text !== "string" || run.environment === undefined || !Array.isArray(run.carried) || typeof run.basis !== "string") {
    throw agentXError("CONFIG_INVALID", "This Get ready run could not be read, so it did not start. Press Get ready again.");
  }
  return run as QueuedSetupRun;
}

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
      // The start (`startTask`) keeps its idempotency record under the principal's own person id, so that is the key a repeat is looked up by (the hashed notice id never matched: a repeat of a started run read as busy).
      earlier: async (requestId) => { const found = await flow.store.get(startIdempotencyKey(input.principal.personId, requestId)); return typeof found?.["taskId"] === "string" ? found["taskId"] : undefined; },
      heads: (name) => sessionHeads(input.session.repositories, companyId, name),
      image: input.session.image, sender: livePersonLabel(developerIdOf(input.principal)),
      // GET READY LOCAL AWS: the services plan each repository's test check runs against, pinned now; absent when the install has no test environment.
      ...servicesPlanOf(flow),
      stopperName: async (by) => input.wiring.displayName?.(by),
      limits: flow.limits,
      // Only the run's starter is told their line's words and the tasks holding their places (`queuedOf`).
      reader: { personId: input.principal.personId, provider: input.principal.provider },
      starter: {
        async start(request) {
          const run: QueuedSetupRun = { requestId: request.requestId, project: request.project, text: request.text, environment: request.environment, carried: request.carried, basis, rerun: request.environment.reason === "again" };
          const caller: TaskStartCaller = { principal: input.principal, client: input.client ?? "app", origin: "app" };
          // A press at the open-workspace limit waits in line like a task (owner decision 8): the run carries its own facts (`queuedRun`), and the host starts it from the line (`queuedSetupStart`).
          const started = await startTask(setupRunDeps(input, input.principal, run), caller, setupRequestOf(run), { setupAgent: { ...setupAgentOf(run, request.seenTaskId), queuedRun: JSON.parse(JSON.stringify(run)) as JsonValue } });
          return { taskId: started.task.taskId, duplicate: started.duplicate };
        },
        // A run that waits in line leaves the line (free); one that started is cancelled as a task is.
        async cancel(request) {
          const task = await readTask(flow, request.taskId);
          if (task?.queued !== undefined && await cancelWaitingOnStop(flow, task, input.principal.personId) !== undefined) return;
          await cancelTask(flow, request.taskId);
        },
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
function noteItems(companyId: OrgId, sessionId: string | undefined, input: Pick<HostedSessionInput, "now" | "principal">, text: string): TransactItem[] {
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
