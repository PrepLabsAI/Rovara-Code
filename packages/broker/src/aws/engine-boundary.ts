import { MEMBERSHIP_READ_FAILED_WORDS, rethrowMembershipReadFailure } from "../core/membership-read.js";
import type { ActionOffer, TaskMoneyV1 } from "@agentx/contracts";
import type { StandingOptions, TaskStanding } from "../core/task-view/index.js";
import type { QueueBlock } from "../core/task-flow/task-queue-read.js";
import type { TaskActionAnswer, TaskActionInput } from "../core-host/task-action-routes.js";
import { logWorkspacePointerIntegrity } from "../core/task-flow/workspace-pointer.js";
// Core boundary (D1-2c; was the engine boundary of migration plan v3.2 lane E2, step 6 part): every AWS entry point that reads or acts on an EXISTING task asks whether the task is the core's, by the
// task's stored mark (core-host/core-task-mark.ts), never by a switch.
//
//   - A task with the mark is the core's. The developer task routes hand it to the core's own handlers (`CoreTaskEntry`, the core host's dev routes: company-aware, they check the caller's
//     company on every read). Nothing on the AWS side reads its record, its workspace or its operations. Without a core entry on this install, or for an operation the core does not serve,
//     the answer is a fixed refusal that never says more than a missing task would to someone who may not see it.
//   - A task with no mark is none of the core's: the old workflow that started it is retired (D1), so it answers as a missing task and is not listed (DEC 254zzz502). Its records are kept.
//
// The mark is written once, with the core task, in the start's own transaction, and never changes; a task without one never gets one. So a verdict about a task that EXISTS is fixed for good
// and is kept (bounded) per state table client. A verdict about an id with no task behind it is never kept, except `core` (a mark, once there, stays).
import { randomUUID } from "node:crypto";
import { GetCommand } from "@aws-sdk/lib-dynamodb";
import { errorBody, AgentXErrorCodeSchema, OrgIdSchema, agentXError, type ActorRef, type ConversationRef, type DeveloperSignInMethod } from "@agentx/contracts";
import { workspaceKey, taskPointerKey as scopedTaskPointerKey } from "../core/task-flow/keys.js";
import { setupCheckRecordKey } from "../core/workspace/task-less-check.js";
import { coreTaskMarkKey, coreTaskMarkOf, type CoreTaskMark } from "../core-host/core-task-mark.js";
import { type DeployedCaller } from "../core-host/dev-routes.js";
import { answerTaskRoute } from "../core-host/task-route-answer.js";
import type { BrokerRequest, BrokerResponse } from "../handler.js";
import { taskPointerKey } from "../developer/task-records.js";
import type { ChatThreadInput, ChatThreadInputResult } from "../core-host/chat-thread-input.js";
import type { ChatDirectMessage, ChatDirectMessageResult } from "../core-host/chat-direct-message.js";

/** The state table, as every AWS reader holds it. */
export interface EngineStateTable {
  documentClient: { send(command: unknown): Promise<unknown> };
  tableName: string;
}

/** The developer task routes the core serves (everything after `/v1/dev/tasks/<id>` that names an operation). */
export const TASK_ENTRY_OPERATIONS = [
  "read", "events", "plan", "messages", "comments", "people", "people/role", "people/take-ownership", "people/requests", "people/candidates", "people/add",
  "readers", "share", "cancel", "close", "workflow/decision", "canvas-closeout/retry", "answers", "evidence",
  "continue", "workflow/retry", "workflow/review", "workflow/send-back", "workflow/review-findings",
  "diff", "pull-requests", "workflow/publish-retry", "workflow/keep-pull-requests", "workflow/feedback", "workflow/feedback-decision",
  "workflow/feedback-retry", "e2e-publication-context", "model-change", "view", "actions", "spec", "checks", "changes", "timeline", "comments/resolve",
] as const;
export type TaskEntryOperation = (typeof TASK_ENTRY_OPERATIONS)[number];

/** The operation a developer task route path names (everything after `/v1/dev/tasks/<id>`), or undefined for a path that is not one. */
export function taskEntryOperation(rest: string): TaskEntryOperation | undefined {
  if (rest === "") return "read";
  if (!rest.startsWith("/")) return undefined;
  const name = rest.slice(1);
  if (/^people\/requests\/[^/]+$/u.test(name)) return "people/requests";
  if (/^readers(?:\/[^/]+)?$/u.test(name)) return "readers";
  if (/^actions\/[^/]+$/u.test(name)) return "actions";
  if (/^comments\/[^/]+\/resolve$/u.test(name)) return "comments/resolve";
  if (name === "actions" || name === "comments/resolve") return undefined;
  if (name === "read" || name === "people/requests") return undefined;
  return (TASK_ENTRY_OPERATIONS as readonly string[]).includes(name) ? name as TaskEntryOperation : undefined;
}

const TASK_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const VERDICTS_MAX = 2_048;
const verdicts = new WeakMap<object, Map<string, boolean>>();

function remembered(table: EngineStateTable): { get(key: string): boolean | undefined } {
  const known = verdicts.get(table.documentClient);
  return { get: (key) => known?.get(`${table.tableName}\u0000${key}`) };
}

function remember(table: EngineStateTable, name: string, core: boolean): void {
  let known = verdicts.get(table.documentClient);
  if (known === undefined) verdicts.set(table.documentClient, known = new Map<string, boolean>());
  const key = `${table.tableName}\u0000${name}`;
  // Bounded: when full, the oldest verdict goes (it is read again when next needed).
  if (known.size >= VERDICTS_MAX && !known.has(key)) known.delete(known.keys().next().value as string);
  known.set(key, core);
}

async function readItem(table: EngineStateTable, key: { pk: string; sk: string }): Promise<Record<string, unknown> | undefined> {
  // A strongly consistent read: a mark is written in the same transaction as its task, so once the task is seen its mark is too.
  const response = await table.documentClient.send(new GetCommand({ TableName: table.tableName, Key: key, ConsistentRead: true })) as { Item?: Record<string, unknown> };
  return response.Item;
}

/** A mark item that is there but is not a mark (garbage): unlike a failed read, which says nothing about the task, this one is a fact about the item. */
export class EngineStampUnreadableError extends Error {
  constructor() { super("a task's engine stamp could not be read"); this.name = "EngineStampUnreadableError"; }
}

/**
 * The task's mark (undefined: none, which is no core task's). A read that fails throws, and so does a mark item that is there but cannot be read as one: only the core's start writes that
 * item, so it is never taken for "not the core's".
 */
export async function readCoreTaskMark(table: EngineStateTable, taskId: string): Promise<CoreTaskMark | undefined> {
  const item = await readItem(table, coreTaskMarkKey(taskId));
  if (item === undefined) return undefined;
  const mark = coreTaskMarkOf(item);
  if (mark === undefined) throw new EngineStampUnreadableError();
  return mark;
}

/**
 * Whether this task is the core's, when it is not yet known whether the task exists (a route's first step): its mark is there. Only a `core` verdict is kept. A malformed id is no core
 * task's (the old route answers it as it always has).
 */
export async function isCoreTask(table: EngineStateTable, taskId: string): Promise<boolean> {
  if (!TASK_ID.test(taskId)) return false;
  const key = `task:${taskId}`;
  // A kept verdict is fixed (a `false` one is kept only by `isCoreTaskThatExists`).
  const known = remembered(table).get(key);
  if (known !== undefined) return known;
  const core = await readCoreTaskMark(table, taskId) !== undefined;
  if (core) remember(table, key, core);
  return core;
}

/** Whether the task is the core's, called only after its record was read and found: the verdict is then fixed and kept. */
export async function isCoreTaskThatExists(table: EngineStateTable, taskId: string): Promise<boolean> {
  const key = `task:${taskId}`;
  const known = remembered(table).get(key);
  if (known !== undefined) return known;
  const core = await readCoreTaskMark(table, taskId) !== undefined;
  remember(table, key, core);
  return core;
}

/**
 * Whether this workspace is a setup check's: its company discovery pointer and scoped META name one company and that company's own SETUP_CHECK record exists, and it holds no task pointer. A check is the core's,
 * but `ownerOfWorkspace` reads a workspace with no task as unavailable, so the administrator's stop asks this first.
 */
export async function isSetupCheckWorkspace(table: EngineStateTable, workspaceId: string): Promise<boolean> {
  const discovery = await readItem(table, { pk: `WORKSPACE#${workspaceId}`, sk: "META" });
  if (discovery?.["entityType"] !== "WORKSPACE_COMPANY_POINTER") return false;
  const company = OrgIdSchema.safeParse(discovery["companyId"]);
  if (!company.success) return false;
  const scoped = await readItem(table, workspaceKey(company.data, workspaceId));
  if (scoped === undefined || scoped["companyId"] !== company.data) return false;
  if (await readItem(table, scopedTaskPointerKey(company.data, workspaceId)) !== undefined) return false;
  return await holdsOwnSetupCheckRecord(table, company.data, workspaceId);
}

/** Whether this company's SETUP_CHECK record for the workspace is there and names this company and this workspace (all three writers set both). */
async function holdsOwnSetupCheckRecord(table: EngineStateTable, company: string, workspaceId: string): Promise<boolean> {
  const record = await readItem(table, setupCheckRecordKey(company, workspaceId));
  return record?.["entityType"] === "SETUP_CHECK" && record["companyId"] === company && record["workspaceId"] === workspaceId;
}

/**
 * Whether a workspace's rows (its META, operations, artifacts, pull requests) are the core's: the task whose pointer it holds is the core's. A workspace with no task pointer is no core
 * task's (every core start writes its pointer with the task), unless it holds its own company's SETUP_CHECK record (a setup check, an eval health run or a saved image's rebuild). Company discovery pointers require a live scoped META on every call; legacy workspace verdicts are kept.
 */
export async function isCoreWorkspace(table: EngineStateTable, workspaceId: string): Promise<boolean> {
  const discovery = await readItem(table, { pk: `WORKSPACE#${workspaceId}`, sk: "META" });
  if (discovery?.["entityType"] === "WORKSPACE_COMPANY_POINTER") return await isCoreCompanyWorkspace(table, workspaceId, discovery);
  const key = `workspace:${workspaceId}`;
  const known = remembered(table).get(key);
  if (known !== undefined) return known;
  const pointer = await readItem(table, taskPointerKey(workspaceId));
  if (pointer === undefined || typeof pointer.taskId !== "string") return false;
  const core = TASK_ID.test(pointer.taskId) ? await isCoreTaskThatExists(table, pointer.taskId) : false;
  remember(table, key, core);
  return core;
}

/** The company's own scoped workspace: its discovery pointer must name a company whose live scoped META says the same (anything else is unavailable, and logged). */
async function companyOfLiveWorkspace(table: EngineStateTable, workspaceId: string, discovery: Record<string, unknown>): Promise<string> {
  const company = OrgIdSchema.safeParse(discovery["companyId"]);
  if (!company.success) { logWorkspacePointerIntegrity(); throw agentXError("NOT_FOUND", "workspace unavailable"); }
  const scoped = await readItem(table, workspaceKey(company.data, workspaceId));
  if (scoped === undefined || scoped["companyId"] !== company.data || (scoped["orgId"] !== undefined && scoped["orgId"] !== company.data)) {
    logWorkspacePointerIntegrity();
    throw agentXError("NOT_FOUND", "workspace unavailable");
  }
  return company.data;
}

/** A workspace with a company discovery pointer: the core's by its task's verdict. */
async function isCoreCompanyWorkspace(table: EngineStateTable, workspaceId: string, discovery: Record<string, unknown>): Promise<boolean> {
  const company = await companyOfLiveWorkspace(table, workspaceId, discovery);
  const pointer = await readItem(table, scopedTaskPointerKey(company, workspaceId));
  // A workspace with no task is the core's only as a genuine system workspace of this company (a setup check, an eval health run or a saved image's rebuild: each holds its company's own SETUP_CHECK record); anything else stays unavailable.
  if (pointer === undefined && await holdsOwnSetupCheckRecord(table, company, workspaceId)) return true;
  if (typeof pointer?.taskId !== "string" || !TASK_ID.test(pointer.taskId)) throw agentXError("NOT_FOUND", "workspace unavailable");
  return await isCoreTaskThatExists(table, pointer.taskId);
}

// ---- the core's own handlers, behind the developer task routes

/** The core's handlers for a developer task request, as the deployment composes them (the core host's dev routes over its caller mapping). Undefined: the core does not serve it. */
export interface CoreTaskEntry {
  route(request: BrokerRequest, caller: CoreEntryCaller): Promise<BrokerResponse | undefined>;
  /**
   * S2: the install administrator's cancel of a core task's workspace. The company is the workspace's own (its discovery pointer and scoped record), the task the one that workspace holds;
   * `authorize` is the admin route's own project check, asked with the task's project, and counts only for an administrator whose live membership is the task's company (Q2: a grant names a
   * project by name only). Throws the missing workspace's words for a workspace that is no core task's of a company on the core.
   * Absent: the deployment does not serve it (the admin route keeps its answer for a core workspace).
   */
  stopWorkspaceForAdmin?(workspaceId: string, administrator: { id: string }, authorize: (project: string, companyId: string) => Promise<void>): Promise<{ taskId?: string; nothingRunning: boolean }>;
  /**
   * L4-U5b: remembers the chat conversation a core task was started from, so what the task later tells that conversation (`core/channel/thread-notices.ts`) has somewhere to go. The company is the CALLER'S live membership's,
   * the task must be one this caller may act on, and the conversation's tenant must belong to that company; anything else records nothing (`false`). Written once: a repeat changes nothing. Absent: the deployment keeps no thread.
   */
  recordThread?(caller: CoreEntryCaller, input: { taskId: string; conversation: ConversationRef; actor: ActorRef }): Promise<boolean>;
  /**
   * L4-U5d: a later message in the chat thread the task was started from, as input for that task (`core-host/chat-thread-input.ts`): an answer to Understand's questions, a note for the plan, or a follow-up note, under the
   * rule the web uses for a core task (the caller's live company, the thread's workspace that company's, the task's owner). A refusal writes nothing and is an answer, not a throw; a throw means nothing was saved (the chat retries).
   * Absent: the deployment takes no input from a thread.
   */
  threadInput?(caller: CoreEntryCaller, input: ChatThreadInput): Promise<ChatThreadInputResult>;
  /**
   * A direct message to Rovara in a chat, for one of the caller's own tasks (`core-host/chat-direct-message.ts`): in the thread of a task's card sent in that direct message, or at the top of it for the caller's only running task. With none or
   * several the answer is fixed words and nothing is saved; the same owner rule and delivery path as every message to a task. A refusal writes nothing and is an answer, not a throw; a throw means nothing was saved (the chat retries).
   * Absent: the deployment takes no direct message.
   */
  directMessage?(caller: CoreEntryCaller, input: ChatDirectMessage): Promise<ChatDirectMessageResult>;
  /**
   * Core task web routes (Cloud #188 item 5): what one of the caller's own core tasks has cost and its limit, for the task list's detail. The company is the caller's live membership's and the task must be one they may
   * act on; `undefined` for anything else (and for any failure). Absent: the deployment gives the list no money for core tasks.
   */
  taskMoney?(caller: CoreEntryCaller, taskId: string): Promise<{ costUsd?: number; runLimitUsd: number; money?: TaskMoneyV1; estimatePendingUsd?: number } | undefined>;
  /**
   * Understand's round on the task list's detail: whether the core's own task read would show this caller the task (the owner, a co-owner or a reader of its People list, in their live company). `false` for anything else
   * and for any failure. Absent: the deployment gives the list no round for core tasks.
   */
  taskReadable?(caller: CoreEntryCaller, taskId: string): Promise<boolean>;
  /**
   * M1 STATUS: where one core task stands for this caller now (the ONE rule `taskStandingFor`: pill, phase, step, the person-free status line), for the task list's detail (`GET /v1/dev/tasks?detail=1`), in process. `undefined` for anything
   * else (the deployment does not serve the registry for them, no member company, another company's task, a task the core's task read would not show them, a read that fails): the row then carries no status, never a made-up one.
   * Absent: the deployment gives the list no status for core tasks.
   */
  taskStanding?(caller: CoreEntryCaller, taskId: string, options?: StandingOptions): Promise<TaskStanding | undefined>;
  /**
   * The queue block of one core task that waits for a place, for the task list's detail (`GET /v1/dev/tasks?detail=1`, `queue`), in process: its place in line, why it waits and the tasks that hold the person's places. Asked for the
   * caller's own task only. `undefined` for a task that does not wait, anything that is not theirs and a read that fails: the row then carries no block. Absent: the deployment gives the list no block (a reader falls back on `statusView`).
   */
  taskQueue?(caller: CoreEntryCaller, taskId: string): Promise<QueueBlock | undefined>;
  /**
   * S1: what one core task offers this person now (the task action registry, `core/task-actions`). `undefined`: the deployment does not serve the registry for them. Absent: the deployment serves no registry.
   */
  /** `place`: the chat or ticket the offers are read for (a press from it): the offers then include a plan's own moves, which only a chat's plan host serves. Absent: the web's list. */
  taskActions?(caller: CoreEntryCaller, taskId: string, place?: { conversation: ConversationRef; actor: ActorRef }): Promise<ActionOffer[] | undefined>;
  /**
   * S1: a chat press of a task action, or the describe of one (the form and the confirm it needs), in process (no HTTP request is made or faked). The caller is the person the broker resolved from the chat account; the core resolves the
   * account again, checks the workspace, binds the surface from the verified chat (never from the press) and judges the press (who, when, revision, confirm digest) before any write. A refusal is an answer; a throw means nothing was done.
   * Absent: the deployment takes no task action from a chat.
   */
  taskAction?(caller: CoreEntryCaller, input: TaskActionInput): Promise<TaskActionAnswer>;
}

/**
 * S2: a Stop that reached the broker from somewhere other than the developer route (Slack's thread stop and Stop button), for a task the core owns: the core's own authorized stop
 * (`POST /v1/dev/tasks/{id}/cancel`, the task's owner or a live owner/admin of its company), as this caller, with a new request id. `stopped` only for the core's 200; any refusal, an
 * unreadable answer and a deployment without a core entry are `refused` (the caller says what a missing or not-yours task says), never the workflow's stop.
 */
export async function stopCoreTaskAs(entry: CoreTaskEntry | undefined, caller: CoreEntryCaller, taskId: string): Promise<"stopped" | "refused"> {
  if (entry === undefined || !TASK_ID.test(taskId)) return "refused";
  const answer = await entry.route({ method: "POST", path: `/v1/dev/tasks/${taskId}/cancel`, headers: {}, body: JSON.stringify({ requestId: randomUUID() }) }, caller);
  return answer !== undefined && isCoreSuccess(answer) ? "stopped" : "refused";
}

/** Where a Slack message sits: the thread's conversation and the Slack account that wrote it, in the shape the task action registry takes (it binds the surface from these, never from a body). */
export interface SlackPlace { conversation: ConversationRef; actor: ActorRef }

/**
 * A typed Stop on a task that is not running (it waits for a plan, an answer or a review) and whose offers (read for this Slack place) include Close, `offered`: there is nothing to cancel, so the stop closes the task through the Slack task action door (`entry.taskAction`: describe the close, then the yes on
 * that describe's confirm digest), as this caller and from this Slack place, so the audit row says Slack. The registry judges who may close (the task's owner only), the same as for the Close button, and the digest binds the move to the
 * preview it showed. `closed` for a done or started close; `needs_web` when the close asks for a choice a chat cannot make (unpublished work to discard); `changed` when the task changed while closing (the digest no longer matched); `refused`
 * only for a real permission refusal (not this person's task, not found for them, a Slack account not linked), an unreadable answer and a deployment without the door; any other refusal (unavailable, busy, not offered after a race, a write
 * that may have happened) is `failed`: worth trying again, never "not yours".
 *
 * The request key is the confirm digest itself (it binds the person, the task's revision and the close preview), so the same stop retried (an invoke the runtime ran twice) is the SAME request to the registry and the engine's close
 * acceptance, and a stop on a task that changed is a new one. A close describe that carries no digest closes nothing.
 */
export async function closeCoreTaskAs(entry: CoreTaskEntry | undefined, caller: CoreEntryCaller, taskId: string, place: SlackPlace, offered: ActionOffer): Promise<"closed" | "needs_web" | "changed" | "failed" | "refused"> {
  if (entry?.taskAction === undefined || !TASK_ID.test(taskId) || offered.id !== "task.close") return "refused";
  const base = { actionId: "task.close", taskId, binding: offered.binding, ...place } as const;
  const described = await entry.taskAction(caller, { mode: "describe", ...base });
  if (described.mode !== "describe") return "refused";
  if (described.description.status !== "ok") return closeRefusalOf(described.description.reason);
  const { spec, confirmDigest } = described.description;
  if (spec.fields.length > 0) return "needs_web";
  if (confirmDigest === undefined) return "failed";
  const done = await entry.taskAction(caller, { mode: "perform", ...base, confirmDigest, requestKey: `slack-stop:${taskId}:${confirmDigest}` });
  if (done.mode !== "perform") return "refused";
  const { result } = done;
  if (result.status !== "refused") return "closed";
  return closeRefusalOf(result.reason);
}

/** The refusals that say the person may not close this task (the only ones a chat answers "not yours"). */
const PERMISSION_REFUSALS: ReadonlySet<string> = new Set(["not_yours", "not_found", "not_linked"]);

/** What a refused describe or close tells a typed stop: a choice the web makes (work written meanwhile), a task that moved on, a real permission refusal, or a failure worth trying again. */
function closeRefusalOf(reason: string): "needs_web" | "changed" | "failed" | "refused" {
  if (reason === "needs_input" || reason === "needs_web") return "needs_web";
  if (reason === "stale") return "changed";
  return PERMISSION_REFUSALS.has(reason) ? "refused" : "failed";
}

/** Where a task stands for this caller, as the task view's status word (`done`, `stopped`, `needs_you`, `waiting`, `working`, `queued`); `undefined` when it cannot be read (not theirs, not served, a read that fails). Read only. */
export async function coreTaskStatusAs(entry: CoreTaskEntry | undefined, caller: CoreEntryCaller, taskId: string): Promise<string | undefined> {
  if (entry?.taskStanding === undefined || !TASK_ID.test(taskId)) return undefined;
  try { return (await entry.taskStanding(caller, taskId))?.view.status; } catch { return undefined; }
}

/**
 * The broker's signed-in caller as the core entry takes it. `amr` is how the person signed in, as the VERIFIED access token states it, set only by the broker's token sign-in; `clientId` is the
 * registered sign-in client whose token made the call (absent for the Rovara CLI).
 */
export interface CoreEntryCaller {
  /** Trusted linked Slack account, supplied by broker sign-in. */
  slackUserId?: string | undefined;
  developerId: string;
  sessionId: string;
  name: string;
  amr?: DeveloperSignInMethod | undefined;
  clientId?: string | undefined;
  /** DEC 236h: set by the broker's sign-in only for the Rovara web app's own sign-in client (`DeveloperCaller.webApp`), never from a request. Everything else that reads the wiki is a tool outside Rovara (L4-WKS). */
  webApp?: true | undefined;
}

/** The developer start route's path: a start is the core's only where the core's routes say so (`undefined` keeps the old start). */
const DEVELOPER_START = "/v1/dev/tasks";
const isStart = (request: BrokerRequest): boolean => request.method === "POST" && request.path.split("?")[0] === DEVELOPER_START;

/**
 * Composes the core host's dev routes (`createCoreDevRoutes`) as the developer task routes' core entry. `deployedCallerOf` is the deployment's identity mapping from the broker's
 * signed-in caller to the principal the core knows (lane ID): undefined, or a throw, answers the sign-in refusal the core's routes give. Nothing here picks a company: the core's
 * routes take it from membership.
 */
export function coreTaskEntryFrom(
  routes: { route(request: BrokerRequest, caller: DeployedCaller): Promise<BrokerResponse | undefined>; taskMoney?(caller: DeployedCaller, taskId: string): Promise<{ costUsd?: number; runLimitUsd: number; money?: TaskMoneyV1; estimatePendingUsd?: number } | undefined>; taskReadable?(caller: DeployedCaller, taskId: string): Promise<boolean>; taskStanding?(caller: DeployedCaller, taskId: string, options?: StandingOptions): Promise<TaskStanding | undefined>; taskQueue?(caller: DeployedCaller, taskId: string): Promise<QueueBlock | undefined>;
    /** S1: the task action registry (core-host/task-action-routes.ts). */ taskActions?(caller: DeployedCaller, taskId: string, place?: { conversation: ConversationRef; actor: ActorRef }): Promise<ActionOffer[] | undefined>; taskAction?(caller: DeployedCaller, input: TaskActionInput): Promise<TaskActionAnswer> },
  deployedCallerOf: (caller: CoreEntryCaller) => Promise<DeployedCaller | undefined>,
  /** L4-U5b: the deployment's thread recording, asked with the caller as the core knows them (`deployedCallerOf`). Absent: the entry has no `recordThread`. */
  recordThread?: (deployed: DeployedCaller, input: { taskId: string; conversation: ConversationRef; actor: ActorRef }) => Promise<boolean>,
  /** L4-U5d: the deployment's thread input, asked with the caller as the core knows them. Absent: the entry has no `threadInput`. */
  threadInput?: (deployed: DeployedCaller, input: ChatThreadInput) => Promise<ChatThreadInputResult>,
  /** The deployment's direct message, asked with the caller as the core knows them. Absent: the entry has no `directMessage`. */
  directMessage?: (deployed: DeployedCaller, input: ChatDirectMessage) => Promise<ChatDirectMessageResult>,
): CoreTaskEntry {
  const taskMoney = routes.taskMoney?.bind(routes);
  const taskReadable = routes.taskReadable?.bind(routes);
  const taskStanding = routes.taskStanding?.bind(routes);
  const taskQueue = routes.taskQueue?.bind(routes);
  const taskActions = routes.taskActions?.bind(routes);
  const taskAction = routes.taskAction?.bind(routes);
  return {
    ...(taskActions === undefined ? {} : {
      async taskActions(caller: CoreEntryCaller, taskId: string, place?: { conversation: ConversationRef; actor: ActorRef }) {
        let deployed: DeployedCaller | undefined;
        try { deployed = await deployedCallerOf(caller); } catch (error) { rethrowMembershipReadFailure(error); return undefined; }
        if (deployed === undefined) return undefined;
        try { return await taskActions(deployed, taskId, place); } catch (error) { rethrowMembershipReadFailure(error); return undefined; }
      },
    }),
    ...(taskAction === undefined ? {} : {
      async taskAction(caller: CoreEntryCaller, input: TaskActionInput): Promise<TaskActionAnswer> {
        // No membership is the same refusal as a person who may not: nothing is written.
        const refused: TaskActionAnswer = input.mode === "describe"
          ? { mode: "describe", description: { status: "refused", code: "TASK_NOT_FOUND", reason: "not_found" } }
          : { mode: "perform", result: { status: "refused", code: "TASK_NOT_FOUND", reason: "not_found", writes: "none" } };
        let deployed: DeployedCaller | undefined;
        try { deployed = await deployedCallerOf(caller); } catch { deployed = undefined; }
        if (deployed === undefined) return refused;
        return await taskAction(deployed, input);
      },
    }),
    ...(taskReadable === undefined ? {} : {
      async taskReadable(caller: CoreEntryCaller, taskId: string) {
        let deployed: DeployedCaller | undefined;
        try { deployed = await deployedCallerOf(caller); } catch (error) { rethrowMembershipReadFailure(error); return false; }
        if (deployed === undefined) return false;
        try { return (await taskReadable(deployed, taskId)) === true; } catch (error) { rethrowMembershipReadFailure(error); return false; }
      },
    }),
    ...(taskQueue === undefined ? {} : {
      async taskQueue(caller: CoreEntryCaller, taskId: string) {
        let deployed: DeployedCaller | undefined;
        try { deployed = await deployedCallerOf(caller); } catch (error) { rethrowMembershipReadFailure(error); return undefined; }
        if (deployed === undefined) return undefined;
        try { return await taskQueue(deployed, taskId); } catch (error) { rethrowMembershipReadFailure(error); return undefined; }
      },
    }),
    ...(taskStanding === undefined ? {} : {
      async taskStanding(caller: CoreEntryCaller, taskId: string, options?: StandingOptions) {
        let deployed: DeployedCaller | undefined;
        try { deployed = await deployedCallerOf(caller); } catch (error) { rethrowMembershipReadFailure(error); return undefined; }
        if (deployed === undefined) return undefined;
        try { return await taskStanding(deployed, taskId, options); } catch (error) { rethrowMembershipReadFailure(error); return undefined; }
      },
    }),
    ...(threadInput === undefined ? {} : {
      async threadInput(caller: CoreEntryCaller, input: ChatThreadInput): Promise<ChatThreadInputResult> {
        // No membership is the same refusal as a person who may not: nothing is written.
        const deployed = await deployedCallerOf(caller);
        if (deployed === undefined) return { outcome: "refused", notice: "not_allowed" };
        return await threadInput(deployed, input);
      },
    }),
    ...(directMessage === undefined ? {} : {
      async directMessage(caller: CoreEntryCaller, input: ChatDirectMessage): Promise<ChatDirectMessageResult> {
        // No membership is the same refusal as a person who may not: nothing is written.
        const deployed = await deployedCallerOf(caller);
        if (deployed === undefined) return { outcome: "task", result: { outcome: "refused", notice: "not_allowed" } };
        return await directMessage(deployed, input);
      },
    }),
    ...(taskMoney === undefined ? {} : {
      async taskMoney(caller: CoreEntryCaller, taskId: string) {
        let deployed: DeployedCaller | undefined;
        try { deployed = await deployedCallerOf(caller); } catch (error) { rethrowMembershipReadFailure(error); return undefined; }
        if (deployed === undefined) return undefined;
        try { return await taskMoney(deployed, taskId); } catch (error) { rethrowMembershipReadFailure(error); return undefined; }
      },
    }),
    ...(recordThread === undefined ? {} : {
      async recordThread(caller: CoreEntryCaller, input: { taskId: string; conversation: ConversationRef; actor: ActorRef }): Promise<boolean> {
        let deployed: DeployedCaller | undefined;
        try { deployed = await deployedCallerOf(caller); } catch { return false; }
        if (deployed === undefined) return false;
        try { return await recordThread(deployed, input); } catch { return false; }
      },
    }),
    async route(request, caller) {
      let deployed: DeployedCaller | undefined;
      let unreadable = false;
      try {
        deployed = await deployedCallerOf(caller);
      } catch {
        deployed = undefined;
        unreadable = true;
      }
      // A start by a person the mapping names no company for is not the core's: the old start answers it, as before. A mapping that failed refuses it.
      if (deployed === undefined && !unreadable && isStart(request)) return undefined;
      // A membership read that FAILED is not "no membership": the retryable 503 (membership-read.ts), which a caller never reads as "sign in again" or "no such task".
      if (unreadable) return { statusCode: 503, headers: { "content-type": "application/json" }, body: JSON.stringify(errorBody({ code: "RUNTIME_UNAVAILABLE", message: MEMBERSHIP_READ_FAILED_WORDS })) };
      if (deployed === undefined) return { statusCode: 401, headers: { "content-type": "application/json" }, body: JSON.stringify(errorBody({ code: "UNAUTHENTICATED", message: "Sign in again." })) };
      return await routes.route(request, deployed);
    },
  };
}

/** The developer routes' own sign-in refusal (developer-routes.ts SIGN_IN_AGAIN). */
const CORE_SIGN_IN_AGAIN = "your Rovara sign-in has ended; run agentx login <url> again";
const CORE_ANSWER_UNREADABLE = "Rovara's answer could not be read. Try again.";

/** Whether a core answer is a success: any 2xx (a saved message answers 201, a started run 202, a no-content answer 204), never only 200. */
export function isCoreSuccess(answer: BrokerResponse): boolean {
  return answer.statusCode >= 200 && answer.statusCode < 300;
}

/** The core's answer as the developer task routes return it: the value for any 2xx (`undefined` for an empty body, as a 204 has), else the AgentXError it names (a code outside the closed list, or a body that is not one, is a fixed error). */
export function coreAnswerValue(answer: BrokerResponse): unknown {
  // A success with nothing to say (204, or an empty body) has no value; it is not "could not be read".
  if (isCoreSuccess(answer) && answer.body.trim() === "") return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(answer.body);
  } catch {
    throw agentXError("RUNTIME_UNAVAILABLE", CORE_ANSWER_UNREADABLE);
  }
  if (isCoreSuccess(answer)) return parsed;
  // The core's sign-in refusal is the developer routes' own.
  if (answer.statusCode === 401) throw agentXError("AUTH_REQUIRED", CORE_SIGN_IN_AGAIN);
  const error = (parsed as { error?: { code?: unknown; message?: unknown } } | null)?.error;
  const code = AgentXErrorCodeSchema.safeParse(error?.code);
  if (!code.success || typeof error?.message !== "string") throw agentXError("RUNTIME_UNAVAILABLE", CORE_ANSWER_UNREADABLE);
  throw agentXError(code.data, error.message);
}

/**
 * D1-1: a developer task route for a task the core owns. The core answers it, whatever the answer is (`core-host/task-route-answer.ts` over the entry's final `route`: its own words for a task it may not show this caller, and for a route it does not serve);
 * this only turns the answer into the developer route's value or error. An install with no core entry has no core to answer: `missing()` is the old route's branch for a task that is not the core's.
 */
export async function serveCoreTaskRoute(entry: CoreTaskEntry | undefined, request: BrokerRequest, caller: CoreEntryCaller, taskId: string, missing: () => Promise<unknown>): Promise<unknown> {
  if (entry === undefined) return await missing();
  const answer = await answerTaskRoute((asked, by) => entry.route(asked, by), request, caller, taskId);
  // The task view and its action door are the core's answers as they are: the view's ETag header and bodiless 304, and a held press's `confirm`/`confirmDigest` beside its refusal, would be lost as a value.
  if (RAW_ANSWER_OPERATIONS.has(taskEntryOperation(request.path.split("?")[0]!.replace(/^\/v1\/dev\/tasks\/[^/]+/u, "")) ?? "read")) return new CoreRawAnswer(answer);
  // A success with no body (204) answers `{}`, never `undefined`: a caller reads `undefined` as "not the core's" (the Slack keep press falls back to the old handler on it).
  return coreAnswerValue(answer) ?? {};
}

/** The operations whose core answer the developer route sends on unchanged (status, headers and body). */
const RAW_ANSWER_OPERATIONS: ReadonlySet<TaskEntryOperation> = new Set(["view", "actions"]);

/** A core answer the developer route returns as it is, never re-serialized as a value. */
export class CoreRawAnswer {
  constructor(readonly response: BrokerResponse) {}
}


/**
 * The developer start, through the core (lane E2 step 6). `undefined`: the old start answers it (no core entry on this install, or a person with no member company). Otherwise the core's answer, as the developer routes return it.
 */
export async function startOnCore(entry: CoreTaskEntry | undefined, request: BrokerRequest, caller: CoreEntryCaller): Promise<{ value: unknown } | undefined> {
  if (entry === undefined || !isStart(request)) return undefined;
  const answer = await entry.route(request, caller);
  return answer === undefined ? undefined : { value: coreAnswerValue(answer) };
}

/**
 * The developer list of the tasks the caller was added to (`GET /v1/dev/tasks?involved=1`, web task channel C5): the core's own answer. Tasks on the old workflow have no involved list (D6: new
 * web features are the core's only), so no core entry, a company the core does not serve and a caller the core does not know all read as an empty list, never an error and never the ordinary list.
 * The core re-checks every task against its live access; anything else it refuses (a bad `limit` or `cursor`) is passed on in its words.
 */
export async function involvedOnCore(entry: CoreTaskEntry | undefined, request: BrokerRequest, caller: CoreEntryCaller): Promise<unknown> {
  const none = { involved: true, tasks: [] };
  if (entry === undefined) return none;
  const answer = await entry.route(request, caller);
  if (answer === undefined || answer.statusCode === 401 || answer.statusCode === 404) return none;
  return coreAnswerValue(answer) ?? none;
}

/**
 * S1: the task action registry's two methods of an entry, to be passed on as they are (a wrapper that composes an entry from another must carry them: a method left out is dropped silently, and `tests/unit/task-actions-surfaces.test.ts`
 * fails when `coreTaskEntryFrom`, the interface and the root's wrapper disagree).
 */
export function taskActionMethodsOf(entry: CoreTaskEntry): Pick<CoreTaskEntry, "taskActions" | "taskAction"> {
  return { ...(entry.taskActions === undefined ? {} : { taskActions: (caller: CoreEntryCaller, taskId: string, place?: { conversation: ConversationRef; actor: ActorRef }) => entry.taskActions!(caller, taskId, place) }),
    ...(entry.taskAction === undefined ? {} : { taskAction: (caller: CoreEntryCaller, input: TaskActionInput) => entry.taskAction!(caller, input) }) };
}
