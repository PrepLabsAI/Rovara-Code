import { checkPublicProject, checkStartRoom, isPublicCompany, PUBLIC_BACKGROUND, PUBLIC_ORIGINS, PUBLIC_PAUSED, publicStartItems } from "../public-compute.js";
import { prepareTaskStartShare } from "./share.js";
import { parsePreviewV2 } from "@agentx/contracts";
import { captureStartQuote } from "../cost/run-usage.js";
import { startAllowanceMicros } from "../cost/estimate.js";
// Lane L6a, task flow core: starting a task (Cloud's `aws/developer-tasks/start.ts`, rewritten onto the W0 ports).
//
// One start is one document-store transaction: the workspace, its preparation (an operation and its staged dispatch message), the task, its
// index row, its callback pointer, the conversation, the idempotency record, the workspace-slot charge, whatever `Admission` and `AuditSink`
// stage, and (for a workflow that understands first) the dispatch row of its first step. Either all of it exists or none of it does.
import { ROVARA_CODE_PROGRAM } from "../plan/program.js";
import { legacyWorkspaceKey } from "./legacy-keys.js";
import {
  developerTaskPolicy,
  AgentXError,
  WorkOriginSchema,
  projectUseRefusal,
  ROVARA_CODE_V2_FOR_NEW_ORGS,
  StartDeveloperTaskRequestSchema,
  WORKFLOW_PATH_REQUIRED,
  agentXError,
  isSystemOwnerId,
  startClientName,
  createWorkflowSnapshot,
  workspaceProjectIndexAttributes,
  when,
  DocumentStoreError,
  type AdmissionTaskStart,
  type JsonValue,
  type StartDeveloperTaskRequest,
  type TransactItem,
} from "@agentx/contracts";
import { taskOwnerKey } from "../../developer/task-records.js";
import { prepareWatchItem } from "./prepare-watch.js";
import { clonePhaseFields } from "./install-phase.js";
import { buildOperation } from "./accept.js";
import { recordAudit, releaseAdmission, stageAdmission, stageAudit } from "./admission.js";
import { taskWorkflowCheckPolicy } from "./check-policy.js";
import { environmentAtStart } from "../environment/derive.js";
import { environmentRepositoriesOf } from "../environment/store.js";
import type { TaskStartCaller, TaskFlowDeps } from "./deps.js";
import { dispatchRowItem } from "./dispatch-rows.js";
import { chargeConflict, chargeItems } from "./limits.js";
import { idOr, limitGate, queueOrRefuse, queuedResult, indexCondition, queueStartItems, queuedStartLost, limitLoweredAtStart, loweredRecordFields, loweredStartLimit, type QueueFacts, type QueuedStart } from "./task-queue.js";
import { developerCharge, startIdempotencyKey, taskIndexKey, taskKey, taskPointerKey, workspaceKey, conversationKey } from "./keys.js";
import { loadOwnedTask, taskViewOf, type TaskView } from "./reads.js";
import { toDocument, type TaskPointerRecord, type TaskRecord, type WorkspaceRecord } from "./records.js";
import { hashJson, iso, limitsOf, log, newId, redactedTitle, storedRequestText } from "./support.js";
import { assertRepositoryHostsKnown } from "../../plugins/routing.js";
import { codeHostMetaHeadReader } from "../meta-repo/head-reader.js";
import { META_PREPARE_FEATURE, metaPrepareFor } from "../meta-repo/prepare-meta.js";
import { setupAgentPointerItem } from "../environment/run-state.js";
import { queuedRunLeaveItem, queuedRunPutItem, queuedRunTaskId } from "../environment/queued-run.js";
import { developerIdOf } from "../sessions/create.js";
import type { PinnedStanding } from "../instructions/pinned.js";
import { setupDriftAtStart } from "../setup-agent/recheck.js";
import { PREPARE_COMPANY_REGISTRIES_FEATURE, PREPARE_PINS_FEATURE, type SetupAgentLimits, type SetupCarryOver, type WikiBuildWire } from "@agentx/contracts";
import { reportOriginOf, startIsReported } from "../report/task-row.js";
import { startWorkEventItems } from "../work-events/flow-events.js";

export interface StartResult {
  task: TaskView;
  /** True when this call returned the task an earlier call with the same request id made. */
  duplicate: boolean;
  /** Set when the task is waiting in its person's queue (every place was taken): where it stands in line and the titles ahead of it. */
  queued?: { position: number; words?: string; aheadOf: string[]; holding?: { taskId: string; title: string; needsPerson: boolean }[] };
}

/** The start's transaction is built again, with a new admission key, when a charge step lost a race; this many tries in all. */
const START_ATTEMPTS = 2;

function parseRequest(value: unknown): StartDeveloperTaskRequest {
  const parsed = StartDeveloperTaskRequestSchema.safeParse(value);
  if (parsed.success) return parsed.data;
  const issue = parsed.error.issues[0];
  // Field names only: the values are the developer's text (R12).
  throw agentXError("CONFIG_INVALID", `${issue?.path.join(".") || "body"}: ${issue?.message ?? "invalid"}`);
}

/**
 * What a setup run adds to a start (`core/setup-agent`): the task is made for setting the project up by running its commands, with these limits, and the project's pointer to its current run is written in the start's own
 * transaction. It holds only while the pointer is the one the caller read (`seenTaskId`), so two runs of one project cannot both start.
 */
export interface SetupAgentStart { limits: SetupAgentLimits; seenTaskId: string | undefined; /** SESSION-1: the Get ready session's descriptor. The preparation only clones, at exactly these commits (the wiki build's mode). */ environment?: NonNullable<TaskRecord["environmentRun"]> | undefined; /** DEC 254zzz431: what the project's last ended run found (a re-run only), kept on the task and sent to the worker. */ carryOver?: SetupCarryOver | undefined; /** Owner decision 8 (2026-12-15): the run's own facts a line entry keeps (`QueuedSetupRun`, plain data), so the run waits in line at a workspace limit and is started later by the host. Absent: the run is refused at a limit, as it was. */ queuedRun?: JsonValue | undefined }

/**
 * What a preparation that only CLONES (a wiki build, a Get ready session: SESSION-1) adds to the prepare payload, pinned to the commits the broker read; anything else runs in best effort (W-PREP: a task never
 * fails because the project's setup or tests fail; only a task's start sets this, the setup check stays strict).
 */
/** The limit a task starts with (`startAllowanceMicros`: the task ceiling its quote carries), as the field it sets on the task and the allowance on the admission request; none when no usable quote was kept (the task's cap then reads the ceiling live). */
function startLimitOf(comparison: TaskRecord["startComparison"], start: { asWorkflow: boolean; understandFirst: boolean; requested: "QUICK" | "FULL" | undefined; workflowPath: "QUICK" | "FULL" }): { task: Pick<TaskRecord, "taskLimitMicros">; admission: Pick<AdmissionTaskStart, "planningAllowanceMicros"> } {
  // A task that understands first and was not told its path has none yet: Understand chooses it.
  const chosenLater = start.asWorkflow && start.requested === undefined && start.understandFirst;
  const micros = startAllowanceMicros(comparison, chosenLater ? undefined : start.workflowPath);
  return micros === undefined ? { task: {}, admission: {} } : { task: { taskLimitMicros: micros }, admission: { planningAllowanceMicros: micros } };
}

/** The optional work already ticked when the task starts, to be priced with its quote: the design review, when the request asks for it (`design first:`) or the project always runs it (a setting that cannot be read prices it without). */
async function tickedAtStart(deps: TaskFlowDeps, project: string, asked: boolean): Promise<{ options?: { designReview: true } }> {
  const always = asked || await deps.designReview?.reviewAlwaysOn?.(deps, project).catch(() => false) === true;
  return always ? { options: { designReview: true } } : {};
}

function clonePrepareOf(run: { setupAgent?: SetupAgentStart; wikiBuild?: WikiBuildStart } | undefined, phase: Record<string, JsonValue>): { requires: boolean; installs: boolean; payload: Record<string, JsonValue> } {
  const pins = run?.wikiBuild?.wire.pins.map((pin) => ({ repository: pin.repo, commit: pin.commit })) ?? run?.setupAgent?.environment?.repos.map((pin) => ({ repository: pin.repo, commit: pin.commit }));
  // A Get ready session's install lines run in the setup sandbox right after, so its preparation also installs the company's private packages (and so needs a worker that can: `prepareInstallsCompanyPackages`).
  // START: a workflow task whose project has no dev container is started in two phases (owner Q1, Q2): the clone now, the install after the plan. It goes only to a worker that lists `prepare.phases.v1`; an older worker prepares in one pass.
  return pins === undefined ? { requires: false, installs: false, payload: { setupMode: "best_effort", ...phase } } : { requires: true, installs: run?.setupAgent?.environment !== undefined, payload: { readOnly: true, pins } };
}

/** The worker features a clone-only preparation needs: pinned and read-only, and for a Get ready session also the company's install step. */
const clonePrepareFeatures = (clone: { requires: boolean; installs: boolean }): string[] => (!clone.requires ? [] : ["task.agentRun", PREPARE_PINS_FEATURE, ...(clone.installs ? [PREPARE_COMPANY_REGISTRIES_FEATURE] : [])]);

/**
 * The company's model check at the start. An ordinary task is refused by it. A Get ready session (SESSION-1) needs the AI only for a repository whose lines fail, so a company whose model is not ready (a refusal, or a
 * readiness fault) still gets every repository that needs none: the session starts with its AI OFF (the worker then ends a repository that needs the AI `needs you`, in plain words), and the company is marked in use.
 */
async function modelGate(deps: Pick<TaskFlowDeps, "startModelCheck" | "markInUse">, session: boolean): Promise<{ refusal?: AgentXError; aiOff: boolean }> {
  if (deps.startModelCheck === undefined) return { aiOff: false };
  if (!session) return { ...(await deps.startModelCheck().then((refusal) => (refusal === undefined ? {} : { refusal }))), aiOff: false };
  const refused = await deps.startModelCheck().then((refusal) => refusal !== undefined, () => true);
  if (refused) await deps.markInUse?.().catch(() => undefined);
  return { aiOff: refused };
}

/** The task record's own fields for a setup run: its purpose, the limits it started with and, on a re-run, what the last ended run found (DEC 254zzz431). Nothing for any other task. */
function setupRunFields(start: SetupAgentStart | undefined, aiOff: boolean): Pick<TaskRecord, "purpose" | "setupAgentLimits" | "setupAgentCarryOver" | "environmentRun"> | Record<string, never> {
  return start === undefined ? {} : { purpose: "setup_agent", setupAgentLimits: start.limits, ...(start.carryOver === undefined ? {} : { setupAgentCarryOver: start.carryOver }), ...(start.environment === undefined ? {} : { environmentRun: aiOff ? { ...start.environment, ai: "off" as const } : start.environment }) };
}

/** Whether a start that finds no room waits in line: a task does, a Get ready run does when it brings its own facts, a wiki build never does. */
const isQueueable = (run: { setupAgent?: SetupAgentStart; wikiBuild?: WikiBuildStart } | undefined): boolean => run?.wikiBuild === undefined && (run?.setupAgent === undefined || run.setupAgent.queuedRun !== undefined);

/** What a queued Get ready run keeps in the line (`QueueFacts.setup`): its facts, the task's setup fields, the project's queued-run marker and the check for a run already waiting. Nothing for any other start. */
function queuedSetupFacts(deps: TaskFlowDeps, run: { setupAgent?: SetupAgentStart } | undefined, project: string, aiOff: boolean): Pick<QueueFacts, "setup"> {
  const queuedRun = run?.setupAgent?.queuedRun;
  if (queuedRun === undefined || run?.setupAgent === undefined) return {};
  return { setup: {
    run: queuedRun, fields: setupRunFields(run.setupAgent, aiOff),
    items: (queuedTaskId, at) => [queuedRunPutItem({ orgId: deps.companyId, project, taskId: queuedTaskId, at })],
    taken: async () => (await queuedRunTaskId(deps.store, deps.companyId, project)) !== undefined,
  } };
}

/** A queued Get ready run that starts leaves the project's queued-run marker in the start's own transaction (the project's pointer takes its place). */
const queuedRunLeaveItems = (deps: TaskFlowDeps, run: { setupAgent?: SetupAgentStart; fromQueue?: QueuedStart } | undefined, project: string): TransactItem[] =>
  run?.setupAgent !== undefined && run.fromQueue !== undefined ? [queuedRunLeaveItem(deps.companyId, project)] : [];

/**
 * What a wiki build run adds to a start (`core/wiki-build`, W3b): the task is made for building the project's wiki, with these limits and these pinned commits (the preparation carries the same pins, read-only,
 * and the worker refuses any difference). `itemsFor` gives the writes that must commit WITH the task (the project's build pointer, which holds only while it is the one the caller read, and the notes row).
 */
export interface WikiBuildStart { wire: WikiBuildWire; itemsFor(taskId: string): TransactItem[] }

type StartRun = { setupAgent?: SetupAgentStart; wikiBuild?: WikiBuildStart; /** The queued task this start makes real: its ids and quote were fixed when it queued. */ fromQueue?: QueuedStart };

// A queued task already consumed its daily start. It must still pass the
// caller and pinned-project checks before creating a workspace.
function publicStartPolicy(deps: TaskFlowDeps, caller: TaskStartCaller, origin: string, run: StartRun | undefined) {
  const publicWork = isPublicCompany(deps.companyId);
  const kind = run?.setupAgent === undefined ? "task" as const : "setup" as const;
  const chargeStart = publicWork && run?.fromQueue === undefined;
  return {
    forbidden: publicWork && (isSystemOwnerId(caller.principal.personId) || !PUBLIC_ORIGINS.has(origin) || caller.scriptToken !== undefined),
    detectDrift: !publicWork && run?.setupAgent === undefined,
    marker: publicWork ? { publicStart: kind } : {},
    items: (at: string) => chargeStart ? publicStartItems(deps.companyId, kind, at) : [],
    checkRoom: async (at?: string) => {
      if (publicWork && deps.admission.enforcesCost !== true) throw agentXError("RUNTIME_UNAVAILABLE", PUBLIC_PAUSED);
      if (chargeStart) await checkStartRoom(deps.store, deps.companyId, kind, at ?? iso(deps));
    },
  };
}

export async function startTask(deps: TaskFlowDeps, caller: TaskStartCaller, value: unknown, run?: StartRun): Promise<StartResult> {
  const parsedRequest = parseRequest(value);
  const { principal } = caller;
  if (principal.companyId !== deps.companyId) throw agentXError("FORBIDDEN", "this person belongs to another company");
  // `design first:` at the start of a request asks for the design to be reviewed before any code. Read only while the stage exists for the company (and after the company check, so another company's request is refused before anything is read); the instructions are then the request without the prefix.
  const designFirst = parsedRequest.workflow === true ? await deps.designReview?.designFirst(parsedRequest.instructions) : undefined;
  const request = designFirst?.designFirst === true ? { ...parsedRequest, instructions: designFirst.rest } : parsedRequest;
  // Direct engine starts and the shared developer API are the app surface. CLI and MCP share
  // a credential/route here, so their free-text client labels cannot distinguish trusted origins.
  const origin = WorkOriginSchema.safeParse(caller.origin);
  if (!origin.success) throw agentXError("CONFIG_INVALID", "invalid task origin");
  const developerId = principal.personId;
  // A script token's task always has the fixed client "Script token": the body cannot choose that text, and the token's own name never reaches a pull request footer or a turn record (the audit names the token).
  // Where the task came from, in words (`startClientName`, contracts).
  const client = startClientName(caller, request.client);
  const asWorkflow = request.workflow === true;
  const payloadHash = hashJson({
    project: request.project, instructions: request.instructions, title: request.title ?? null,
    ...(asWorkflow ? { workflow: true, ...(request.workflowPath === undefined ? {} : { workflowPath: request.workflowPath }) } : {}),
  });
  const idempotencyKey = startIdempotencyKey(developerId, request.requestId);

  // R8: a retried call returns the first task, whatever changed since.
  const returning = async (previous: { taskId: string; payloadHash: string }): Promise<StartResult> => {
    if (previous.payloadHash !== payloadHash) throw agentXError("IDEMPOTENCY_CONFLICT", "this request_id was already used for another task; use a new request_id");
    const earlierTask = await loadOwnedTask(deps, caller, previous.taskId);
    return earlierTask.queued === undefined ? { task: await taskViewOf(deps, earlierTask), duplicate: true } : queuedResult(deps, earlierTask, true);
  };
  const earlier = async (): Promise<{ taskId: string; payloadHash: string } | undefined> => {
    // A start from the queue is the first start of the queued task: the record that answers a repeat is its own.
    if (run?.fromQueue !== undefined) return undefined;
    const found = await deps.store.get(idempotencyKey);
    return typeof found?.taskId === "string" && typeof found.payloadHash === "string" ? { taskId: found.taskId, payloadHash: found.payloadHash } : undefined;
  };
  const previous = await earlier();
  if (previous !== undefined) return returning(previous);

  const taskId = idOr(deps, run?.fromQueue?.taskId);
  const refused = async (error: AgentXError): Promise<never> => {
    // A refusal is recorded and writes nothing else: no task, no charge, no machine time.
    await recordAudit(deps, { eventId: `task.start_refused:${taskId}`, actor: { type: "person", id: developerId }, action: "task.start_refused", subject: { type: "task", id: taskId }, details: { project: request.project, code: error.code } });
    throw error;
  };

  // Access comes from the identity adapter's read-only answer; it is asked again at every step that spends.
  // Refuse before readiness (and its in-use mark); the refusal audit records the access denial without revealing readiness.
  const purpose = run?.setupAgent !== undefined ? "setup_agent" : run?.wikiBuild !== undefined ? "wiki_build" : undefined;
  const verdict = await deps.access.checkStart(principal, request.project, purpose, origin.data);
  if (!verdict.allowed) return refused(agentXError(verdict.code, verdict.message));
  const cohort = publicStartPolicy(deps, caller, origin.data, run);
  if (cohort.forbidden) return refused(agentXError("FORBIDDEN", PUBLIC_BACKGROUND));

  // Hosted signed-price readiness can throw here: no in-use mark, refusal
  // audit, admission or task write may precede it. Ordinary model refusals
  // still use the existing audited refusal path.
  const model = await modelGate(deps, run?.setupAgent?.environment !== undefined);
  if (model.refusal !== undefined) return refused(model.refusal);
  const aiOff = model.aiOff;
  if (request.agent !== undefined || request.input !== undefined) return refused(agentXError("CONFIG_INVALID", "agents are not set up in this deployment"));

  // The project's current revision that cannot be read is refused with its stable sentence (arch rule 9), after the refusal is recorded; it is never swapped for an older one.
  let project: Awaited<ReturnType<typeof deps.projects.latest>>;
  try {
    project = await deps.projects.latest(request.project);
  } catch (error) {
    if (error instanceof AgentXError) return refused(error);
    throw error;
  }
  if (project === undefined) return refused(agentXError("PROJECT_NOT_FOUND", `project \`${request.project}\` doesn't exist`));
  // An archived project accepts no new work (Cloud's requireNewWorkAllowed).
  if (project.archived === true) return refused(agentXError("PROJECT_ARCHIVED", `project \`${request.project}\` is archived; unarchive it to start new work`));
  await checkPublicProject(deps.store, deps.companyId, project.definition);
  await cohort.checkRoom();
  const policy = developerTaskPolicy(project.definition);
  if (!policy.enabled) return refused(agentXError("FORBIDDEN", "tasks from AI tools are turned off for this project"));
  let share;
  try {
    share = await prepareTaskStartShare(deps, caller, request.project, policy.share === "required", request);
  } catch (error) { return refused(shareStartError(error)); }
  // Every repository of the project must live on a code host this install registered, before the budget, the limits and any write.
  if (deps.codeHosts !== undefined) {
    try {
      assertRepositoryHostsKnown(deps.codeHosts, project.definition.repositories);
    } catch (error) {
      if (error instanceof AgentXError) return refused(error);
      throw error;
    }
  }

  // The stored record reads without the rules that judge new input (arch rule 8), so they are asked again here, where it is used, before the budget, the limits and any machine: an external check nothing in this release runs (lane P2, review M2, the
  // sentence it has always had), a reserved or secret-looking command env, an allowed website that is a public suffix, a reserved E2E check id. Each refuses with its own fixed sentence and stable id (`projectUseRefusal`).
  // The project's own `setup` and `readiness` lists are not read (ENVREC), so a command in them is not judged either: what runs is the Environment's lines, judged where they are saved and again when sent to a worker.
  const barred = projectUseRefusal({ ...project.definition, setup: [], readiness: [] });
  if (barred !== undefined) return refused(barred);

  // ENVREC: the Environment of each repository, pinned the same way: a later save changes the NEXT task. A repository with no record, or one that cannot be read, installs nothing and the task starts anyway (its pull request says so).
  const environment = await environmentAtStart(deps.store, deps.companyId, request.project, environmentRepositoriesOf(project.definition.repositories));
  // The preparation is sent from a process that holds no code host, so the repositories with no saved setup are read here, where one is held (`readRepositoriesAtStart`, wired to `warmInstallScans`).
  await deps.readRepositoriesAtStart?.(request.project, project.definition, environment).catch(() => undefined);
  // A task is never refused for want of a saved setup (owner, 2026-12-06): with none, its own run prepares the workspace from the install lines Rovara detects (`withDetectedInstall`, at the preparation) and says so if that could not finish.

  const understandFirst = asWorkflow && (deps.understandFirst ?? ROVARA_CODE_V2_FOR_NEW_ORGS);
  // A workflow with no Quick or Full path is Understand's to choose on version 1.1.0; anywhere else the explicit path is required.
  if (asWorkflow && request.workflowPath === undefined && !understandFirst) return refused(agentXError("CONFIG_INVALID", WORKFLOW_PATH_REQUIRED));
  const workflowPath = request.workflowPath ?? "QUICK";

  const charge = developerCharge({ companyId: deps.companyId, developerId });
  const limits = await limitsOf(deps);
  // The quote the task starts with (a task from the queue keeps the one it was given when it queued), and the limit that quote sets. Captured once, here or when the task queues.
  const quote = async (): Promise<TaskRecord["startComparison"]> => {
    if (run?.fromQueue !== undefined) return run.fromQueue.startComparison;
    if (!asWorkflow || run?.setupAgent !== undefined || run?.wikiBuild !== undefined || deps.captureStartComparison === undefined) return undefined;
    try {
      // The design review is part of planning, so a task that starts with it (`design first:`, or a project that always runs it) is quoted with it: its planning allowance covers it (owner review 2026-12-03).
      const quoted = parsePreviewV2(await deps.captureStartComparison({ project: request.project, inputText: request.instructions, ...await tickedAtStart(deps, request.project, designFirst?.designFirst === true) }));
      const capturedAt = iso(deps);
      if (quoted !== undefined && quoted.orgId === deps.companyId && quoted.project === request.project && Date.parse(quoted.asOf) <= Date.parse(capturedAt) && Date.parse(quoted.expiresAt) > Date.parse(capturedAt)) return { ...quoted, selectedPath: workflowPath };
    } catch { /* Unavailable advisory data never authorizes or prevents a start. */ }
    return undefined;
  };
  const limitFor = (comparison: TaskRecord["startComparison"]) => startLimitOf(comparison, { asWorkflow, understandFirst, requested: request.workflowPath, workflowPath });
  const title = redactedTitle(request);
  const ownerKey = taskOwnerKey(developerId, taskId);
  const requestText = storedRequestText(request.instructions);
  const replay = async () => {
    const winner = await earlier();
    return winner === undefined ? undefined : returning(winner);
  };
  const queueFacts: QueueFacts = { replay, caller, value, taskId, payloadHash, idempotencyKey, project: request.project, title, revision: project.definition.revision, ownerKey, requestText, client, origin: origin.data, share, charge, quote, limitFor: (comparison) => limitFor(comparison).task };
  // A wiki build is never queued. A Get ready run queues when it brings its own facts (`queuedRun`, owner decision 8, 2026-12-15): the same line, the same fence and the same limit as a task.
  Object.assign(queueFacts, queuedSetupFacts(deps, run, request.project, aiOff));
  const queueGate = { limits, queueable: isQueueable(run), facts: queueFacts, refuse: refused };
  // The person's places: a full one waits in line (the task is made, queued, and answered as such); the install being full refuses.
  const gated = await limitGate(deps, { ...queueGate, charge, fromQueue: run?.fromQueue });
  if (gated !== undefined) return gated;
  // A task from the queue starts under the limit it queued with, unless the per-task limit fell meanwhile: it then runs under the new limit when its estimate fits (and says so), and is refused in words when it does not.
  const lowered = await limitLoweredAtStart(deps, taskId, run?.fromQueue, refused);

  const receivedAt = iso(deps);
  const workspaceId = idOr(deps, run?.fromQueue?.workspaceId);
  const conversationId = idOr(deps, run?.fromQueue?.conversationId);
  const prepareOperationId = newId(deps);
  const revision = project.definition.revision;
  const extras = deps.startExtras?.({ taskId, workspaceId, project: request.project, title, principal, client, receivedAt, origin: origin.data, ...(purpose === undefined ? {} : { purpose }), ...(caller.ticket === undefined ? {} : { ticket: caller.ticket }) });
  // L4-DR (DEC 254z c): the free drift check. No model runs; the base commit's setup files are compared with the snapshot saved at the setup's approval, and a change starts the project's own setup check by itself (once per
  // commit, under the monthly cap on automatic runs). The task is not held here: only its first coding run waits for the result. A setup run (it IS the fix) is never checked; any fault is logged and the start goes on.
  const driftItems = cohort.detectDrift ? await setupDriftAtStart(deps, { project: request.project, taskId, definition: project.definition }) : [];
  // The approved test environment the task starts with, pinned in the start's own transaction: a later approval changes the NEXT task, never this one.
  const testEnvironment = asWorkflow ? await deps.testEnvironment?.forStart({ project: request.project, taskId, definition: project.definition }) : undefined;

  // The project's playbook is read now, at the head of the default branch, and the task keeps the commit: every step of this task reads the file at it, so one task runs under one playbook. A file that cannot be
  // used, or a host that does not answer, refuses the start with the reason: a task is never started under rules it cannot be given.
  let playbookCommit: string | undefined;
  let standingPin: PinnedStanding | undefined;
  try {
    playbookCommit = await deps.standingInstructions?.pin(request.project);
    // Hosted: the file at that commit and the company's rules are copied onto the workspace now, for the dispatcher (which reads neither the code host nor the company's rules). The same refusals as the pin.
    standingPin = await deps.standingInstructions?.pinContent?.(request.project, playbookCommit);
  } catch (error) {
    if (error instanceof AgentXError) return refused(error);
    throw error;
  }
  const workspace: WorkspaceRecord = {
    ...workspaceKey(deps.companyId, workspaceId), sk: "META", entityType: "WORKSPACE", id: workspaceId, companyId: deps.companyId, orgId: deps.companyId, ownerKey,
    ...cohort.marker,
    projectName: project.definition.name, projectRevision: revision, ...(playbookCommit === undefined ? {} : { playbookCommit }), ...(standingPin === undefined ? {} : { standingPin: toDocument(standingPin) }), environmentPin: environment.pins, status: "PREPARING", activeOperationId: prepareOperationId, fence: 1,
    ...workspaceProjectIndexAttributes({ orgId: deps.companyId, projectName: project.definition.name, createdAt: receivedAt }),
    createdAt: receivedAt, updatedAt: receivedAt,
  };
  // A project whose meta repository is separate from its code: the repository's head is pinned now, through the code host, and the worker materializes exactly that commit. A head that cannot be
  // read refuses the start (a project's team rules are never skipped); the commit the worker reports is kept on the task only when it is this one.
  let meta: Awaited<ReturnType<typeof metaPrepareFor>>;
  try {
    meta = await metaPrepareFor(project.definition, codeHostMetaHeadReader(deps.codeHosts, project.definition), deps.companyId);
  } catch (error) {
    if (error instanceof AgentXError) return refused(error);
    throw error;
  }
  const clone = clonePrepareOf(run, clonePhaseFields(asWorkflow, project.definition, environment));
  const prepare = buildOperation(deps, {
    workspace, kind: "prepare", requestId: newId(deps), operationId: prepareOperationId, now: receivedAt, recordRequest: false,
    // A wiki build's or a Get ready session's preparation only clones (read-only: no devcontainer, no setup command) and refuses a repository that is not at the commit the broker pinned.
    dispatch: {
      kind: "prepare", projectRevision: revision,
      payload: {
        ...(meta.meta === undefined ? {} : { meta: JSON.parse(JSON.stringify(meta.meta)) as JsonValue }),
        ...clone.payload,
      },
      ...(meta.meta === undefined && !clone.requires ? {} : { requires: [...(meta.meta === undefined ? [] : [META_PREPARE_FEATURE]), ...clonePrepareFeatures(clone)] }),
    },
    requester: { personId: developerId, provider: principal.provider },
  });
  const startComparison = await quote();
  const startLimit = loweredStartLimit(lowered, limitFor(startComparison));
  const task: TaskRecord = {
    ...taskKey(taskId), entityType: "DEVELOPER_TASK", companyId: deps.companyId, taskId, developerId, provider: principal.provider, developerName: principal.displayName,
    ...trustedSlackLink(caller),
    ...(startComparison === undefined ? {} : { startComparison }),
    // The limit the task starts with (owner decision 2026-12-03): a Full task's planning stages, priced from its request, and a Quick task's whole run. Approving a Full plan freezes the limit again from the plan (`task-limit.ts`).
    ...startLimit.task,
    ...loweredRecordFields(lowered, receivedAt),
    origin: origin.data, client, project: request.project, title, workspaceId, ownerKey, conversationId, startingRevision: revision, environmentPin: environment.pins, charge, shared: share !== undefined, ...(share === undefined ? {} : { share }),
    // A workflow task quotes the request in each plan's "why".
    ...(asWorkflow ? { requestText } : {}),
    // A task intake started from a ticket says so, so its request is shown as the ticket's words and not as the owner's.
    ...(caller.ticket === undefined ? {} : { ticket: { system: caller.ticket.system, id: caller.ticket.id } }),
    ...(designFirst?.designFirst === true ? { designFirst: { by: developerId, at: receivedAt } } : {}),
    createdAt: receivedAt, updatedAt: receivedAt,
    ...(extras?.sessionId === undefined ? {} : { sessionId: extras.sessionId }),
    ...setupRunFields(run?.setupAgent, aiOff),
    ...(run?.wikiBuild === undefined ? {} : { purpose: "wiki_build" as const, wikiBuild: run.wikiBuild.wire }),
    ...(asWorkflow ? { workflow: createWorkflowSnapshot({
      taskId, ownerId: ownerKey, now: receivedAt, path: workflowPath, checkPolicy: taskWorkflowCheckPolicy(project.definition, environment.checks, environment.pins.map((pin) => pin.repo)),
      // A 1.1.0 workflow alone may hold the Understand stage: it starts at UNDERSTAND/READY, and says whether the request or Understand chose the path.
      ...(understandFirst ? { definitionVersion: "1.1.0" as const, understand: true, pathFrom: request.workflowPath === undefined ? "understand" as const : "request" as const } : {}),
      // Rovara Code's own sequence (plan, plan check, coding, checks, reviews, pull request): the plan check reads each coding plan before a person sees it.
      ...(understandFirst && deps.planCheck !== false ? { program: ROVARA_CODE_PROGRAM } : {}),
    }) } : {}),
  };
  task.usageStartQuote = await captureStartQuote(deps, task, iso(deps));
  const pointer: TaskPointerRecord = {
    ...taskPointerKey(deps.companyId, workspaceId), entityType: "DEVELOPER_TASK_POINTER", taskId, developerId,
    requester: { kind: "developer", developerId, provider: principal.provider },
    conversationId, firstRequestId: newId(deps),
    // FR-019: the instructions exactly as sent. A task that understands first queues no planning run: its first step is the flow's.
    ...(understandFirst ? {} : { pendingPrompt: request.instructions }),
    ...(asWorkflow && !understandFirst ? { pendingWorkflowMode: "PLAN" as const } : {}),
    // A setup run's first step is its own, after the preparation: it runs the project's commands in a setup sandbox.
    ...(run?.setupAgent === undefined ? {} : { pendingWorkflowMode: "SETUP_AGENT" as const }),
    // A wiki build's first step is its own, after the preparation: it reads the pinned commits with read-only tools.
    ...(run?.wikiBuild === undefined ? {} : { pendingWorkflowMode: "WIKI_BUILD" as const }),
  };
  const steps = (staged: readonly TransactItem[], taskItem: TaskRecord): TransactItem[] => [
    ...chargeItems(charge, limits, taskId, receivedAt),
    ...cohort.items(receivedAt),
    ...staged,
    ...stageAudit(deps, { eventId: `task.started:${taskId}`, actor: { type: "person", id: developerId }, action: "task.started", subject: { type: "task", id: taskId }, details: { project: request.project, workflow: asWorkflow, ...(asWorkflow ? { path: workflowPath } : {}) } }),
    { kind: "put", item: toDocument(workspace), condition: when.absent() },
    { kind: "put", item: { ...legacyWorkspaceKey(workspaceId), entityType: "WORKSPACE_COMPANY_POINTER", workspaceId, companyId: workspace.companyId }, condition: when.absent() },
    ...prepare.items,
    prepareWatchItem(deps.companyId, receivedAt, workspaceId, prepareOperationId, taskId),
    { kind: "put", item: toDocument({ ...taskItem, ...(run?.fromQueue === undefined ? {} : { queuedFrom: { at: run.fromQueue.queuedAt } }) }), condition: run?.fromQueue === undefined ? when.absent() : when.and(when.exists("queued"), when.notExists("closedAt")) },
    { kind: "put", item: { ...taskIndexKey(developerId, receivedAt, taskId), entityType: "DEVELOPER_TASK_INDEX", taskId, orgId: deps.companyId, project: request.project, title, client, status: "STARTING", shared: share !== undefined, startingRevision: revision, workspaceId, createdAt: receivedAt, updatedAt: receivedAt }, ...indexCondition(run?.fromQueue) },
    { kind: "put", item: toDocument(pointer), condition: when.absent() },
    { kind: "put", item: { ...conversationKey(deps.companyId, workspaceId, conversationId), entityType: "CONVERSATION", id: conversationId, workspaceId, createdAt: receivedAt, updatedAt: receivedAt }, condition: when.absent() },
    ...(run?.fromQueue === undefined ? [{ kind: "put" as const, item: { ...idempotencyKey, entityType: "IDEMPOTENCY", taskId, payloadHash }, condition: when.absent() }] : queueStartItems(deps, developerId, run.fromQueue, receivedAt)),
    // A task that understands first starts by understanding the request, as a dispatch row like every automatic step; it runs once the preparation has ended.
    ...(understandFirst ? [dispatchRowItem(deps, taskId, 1, "UNDERSTAND", receivedAt)] : []),
    ...(extras?.items ?? []),
    // Slice A4: the task's first work events (it started, and what it waits for first), next to its report row and under the same rule; only when the flow writes events.
    ...(deps.workEvents === true && run?.setupAgent === undefined && startIsReported({ origin: origin.data, receivedAt }) ? startWorkEventItems({ companyId: deps.companyId, taskId, project: request.project, origin: reportOriginOf(origin.data), receivedAt, workflow: task.workflow }) : []),
    ...driftItems,
    ...(testEnvironment?.pin === undefined ? [] : [testEnvironment.pin]),
    ...(testEnvironment?.extra ?? []),
    // A queued Get ready run that starts leaves the project's queued-run marker in this same transaction (the pointer takes its place).
    ...queuedRunLeaveItems(deps, run, request.project),
    ...(run?.setupAgent === undefined ? [] : [setupAgentPointerItem({ orgId: deps.companyId, project: request.project, taskId, requestId: request.requestId, requestedBy: developerIdOf(principal), basedOnRevision: revision, startedAt: receivedAt, limits: run.setupAgent.limits, seenTaskId: run.setupAgent.seenTaskId })]),
    ...(run?.wikiBuild === undefined ? [] : run.wikiBuild.itemsFor(taskId)),
  ];
  // What the host's admission may set its allowance by: the path (Quick or Full) and the flow options. A task that understands first and was not told the path has none yet: Understand chooses it.
  const admissionTaskStart: AdmissionTaskStart = {
    workflow: asWorkflow,
    ...startLimit.admission,
    ...(asWorkflow ? { ...(request.workflowPath === undefined && understandFirst ? { pathFrom: "understand" as const } : { path: workflowPath, pathFrom: "request" as const }) } : {}),
    ...(designFirst?.designFirst === true ? { designFirst: true } : {}),
  };
  const idempotencyIndex = (items: readonly TransactItem[]): number => items.findIndex((item) => item.kind === "put" && item.item.pk === idempotencyKey.pk && item.item.sk === idempotencyKey.sk);

  for (let attempt = 1; attempt <= START_ATTEMPTS; attempt += 1) {
    // The admission key is made from this call's own task id and the try: a second call for the same request holds its own allowance (the first
    // call that commits wins; the other gives back only its own), and a try after a lost race is not answered with the old decision.
    const admitted = await stageAdmission(deps, { idempotencyKey: `task.start:${taskId}:${attempt}`, action: "task.start", actor: principal, projectName: request.project, subject: { type: "task", id: taskId }, taskStart: admissionTaskStart });
    if ("refusal" in admitted) return refused(admitted.refusal);
    const taskItem: TaskRecord = admitted.reservationId === undefined ? task : { ...task, admissionReservationId: admitted.reservationId };
    const items = steps(admitted.items, taskItem);
    let result;
    try {
      result = await deps.store.transact(items);
    } catch (error) {
      // A lost race did not commit: the allowance goes back. Any other fault may have committed, so the reservation is left (it expires) rather
      // than given back under a task that exists.
      if (error instanceof DocumentStoreError && error.code === "conflict") {
        await releaseAdmission(deps, admitted.reservationId);
        throw agentXError("WORKSPACE_BUSY", "Rovara could not start the task just now; try again with the same request_id");
      }
      throw error;
    }
    if (result.applied) {
      // The message is handed to its queue now; a relay from a timer does it too if this one is lost, so a failure here never fails the start.
      await deps.outbox.relay({ companyId: deps.companyId, ids: [prepare.operation.id] }).catch((error: unknown) => log(deps, { event: "task_flow.relay_failed", error: error instanceof Error ? error.message : "unknown" }));
      return { task: await taskViewOf(deps, taskItem), duplicate: false };
    }
    // Not committed: this call's own allowance goes back (another call's has a key of its own), unless our own charge is found in place, which means the
    // transaction committed after all and the task holds the allowance.
    const failed = result.failed;
    const conflict = chargeConflict(failed, 0);
    if (conflict !== "already_charged") await releaseAdmission(deps, admitted.reservationId);
    // This task's own charge is there: the transaction committed and only its answer was lost. Or the same request, sent again, committed first.
    const lost = run?.fromQueue === undefined ? undefined : await queuedStartLost(deps, taskId);
    if (lost !== undefined) return lost;
    const concurrent = conflict === "already_charged" || failed.includes(idempotencyIndex(items)) ? await earlier() : undefined;
    if (concurrent !== undefined) return returning(concurrent);
    await cohort.checkRoom(receivedAt);
    if (conflict === "member" || conflict === "organization") return queueOrRefuse(deps, queueGate, conflict);
    log(deps, { event: "task_flow.start_retry", attempt, failed: failed.length });
  }
  throw agentXError("WORKSPACE_BUSY", "Rovara could not start the task just now; try again with the same request_id");
}

function shareStartError(error: unknown): AgentXError {
  if (error instanceof AgentXError) return error;
  throw error;
}

function trustedSlackLink(caller: TaskStartCaller): Pick<TaskRecord, "slackUserId"> {
  return caller.slackUserId === undefined ? {} : { slackUserId: caller.slackUserId };
}
