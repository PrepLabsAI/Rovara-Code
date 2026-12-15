import { locateWorkspace, type WorkspaceLocation } from "./workspace-location.js"; import { limitLoweredCardWords, limitLoweredWords, queuePlaceOf, type QueuedPlace } from "./task-queue-read.js";
// Lane L6a, task flow core: reading a task. A task of someone else reads as "not found" (no leak).
import { PullRequestSummarySchema, redactBlockReason, workflowStopOf, OrgIdSchema, agentXError, type DeveloperTaskFailure, type QueueReason, type DeveloperTaskView, type DeveloperTaskStatus, type SetupFailureView, type StoredDocument, type WorkflowSnapshot } from "@agentx/contracts";
import { taskStartupView, deriveTaskStatus, taskIndexKey, type DeveloperTaskIndexRecord } from "../../developer/task-records.js";
import { taskOwnerView, type TaskOwnerView } from "../../developer/task-owner-view.js";
import { taskNotFound } from "./access.js";
import { memoizedRead } from "../request-read-memo.js";
import type { TaskCaller, TaskFlowDeps } from "./deps.js";
import { OPERATION_SK_PREFIX, taskKey } from "./keys.js";
import { setupOutcomeNotice, setupRecheckLineOf } from "../setup-agent/recheck-rows.js";
import { setupFailureField } from "../prepare/outcome.js";
import { reportFeatureKey, reportTaskFeatureKey } from "@agentx/contracts";
import { featureOf, resolveFeature, taskFeatureOf } from "../report/feature-store.js";
import { fromDocument, type OperationRecord, type TaskPointerRecord, type TaskRecord, type WorkspaceRecord } from "./records.js";

export interface TaskView extends QueueViewFields {
  taskId: string;
  /** The task's own person (Q7). Absent for a record with no sign-in owner. */
  owner?: TaskOwnerView;
  project: string;
  title: string;
  status: DeveloperTaskStatus;
  startupReason?: DeveloperTaskView["startupReason"];
  closing: boolean;
  workspaceId: string;
  startingRevision: number;
  createdAt: string;
  updatedAt: string;
  closedAt?: string;
  workflow?: { definitionVersion: string; path: string; stage: string; state: string; revision: number; blockReason?: string; /** The limit a spending stop blocked the step at, beside `blockReason` (whose words are unchanged); absent for any other block. */ stop?: { limit: string } };
  failure?: DeveloperTaskFailure;
  pullRequests?: Array<{ repository: string; number: number; url: string; state: "open" | "closed" | "merged" }>;
  operations: Array<{ id: string; kind: string; status: string; workflowMode?: string; /** The limit that stopped the run (W-STOP), when one did; absent otherwise. */ stopLimit?: string }>;
  /** W-PREP: "Setup did not finish; work continues." when the task's own preparation could not finish the project's setup. Otherwise L4-DR (DEC 254z c): the one quiet line when Rovara re-checked the project's setup for this task ("Setup re-checked after dependency files changed: still works."). Absent when there was no drift. */
  setupRecheck?: string;
  /** The step that stopped the task's own setup (its number, command, how it ended and the scrubbed end of its output), so a person needs no special access to see why. Absent unless the setup did not finish. */
  setupFailure?: SetupFailureView;
  /** ENVREC: the Environment of each repository the task started with: the revision it used, or why none (`not_set_up`, `unreadable`, `address_changed`). Absent on a task that started before the Environment existed. */
  environment?: Array<{ repo: string; state: string; revision?: number }>;
  feature?: { id: string; name: string; source: string } | null;
}

export async function readTask(deps: Pick<TaskFlowDeps, "store">, taskId: string): Promise<TaskRecord | undefined> {
  return fromDocument<TaskRecord>(await deps.store.get(taskKey(taskId)));
}

/** The task, if the caller may act on it; otherwise TASK_NOT_FOUND, the same as for a task that does not exist. */
export async function loadOwnedTask(deps: TaskFlowDeps, caller: TaskCaller, taskId: string): Promise<TaskRecord> {
  const task = await readTask(deps, taskId);
  if (caller.principal.companyId !== deps.companyId || task === undefined || task.companyId !== deps.companyId || !(await deps.access.canAct(caller.principal, task))) throw taskNotFound();
  return task;
}

export async function workspaceOperations(deps: Pick<TaskFlowDeps, "store" | "companyId">, workspaceId: string): Promise<OperationRecord[]> {
  if (!OrgIdSchema.safeParse(deps.companyId).success) throw agentXError("CONFIG_INVALID", "workspace company is invalid");
  const location = await locateWorkspace(deps, workspaceId);
  return location === undefined ? [] : operationsAt(deps, location);
}

/** A workspace's operations, read from the table once for a request (LIST-SPEED 1211: a list row's money, status, queue and standing each ask for them; a write the request makes empties the memo). */
function operationsAt(deps: Pick<TaskFlowDeps, "store" | "companyId">, location: WorkspaceLocation): Promise<OperationRecord[]> {
  return memoizedRead(`operations\u0000${deps.companyId}\u0000${location.workspaceKey.pk}`, () => readOperationsAt(deps, location));
}

async function readOperationsAt(deps: Pick<TaskFlowDeps, "store" | "companyId">, location: WorkspaceLocation): Promise<OperationRecord[]> {
  const items: StoredDocument[] = [];
  let cursor: string | undefined;
  // Ten reads of at most 200 rows and DynamoDB's 1 MB page each, plus a 1-row completion probe.
  // Large rows can exhaust the read bound before 2,000 rows; never return partial operations.
  for (let reads = 0; reads <= 10; reads++) {
    const page = await deps.store.query({ pk: location.workspaceKey.pk, sk: { op: "beginsWith", prefix: OPERATION_SK_PREFIX }, limit: reads === 10 ? 1 : 200,
      ...(cursor === undefined ? {} : { cursor }) });
    if (reads === 10) {
      if (page.items.length > 0 || page.cursor !== undefined) throw agentXError("CONFIG_INVALID", "workspace operation read limit exceeded (10 reads, each up to 1 MB, plus a completion probe)");
      break;
    }
    // A row with no stored company is no company's (#1650).
    items.push(...page.items.filter((item) => item["entityType"] !== "WORKSPACE_COMPANY_POINTER" && item["companyId"] === deps.companyId));
    cursor = page.cursor;
    if (cursor === undefined) break;
  }
  // Oldest first; a hold of the workspace takes the next fence, so the fence orders operations made in one instant.
  return items.map((item: StoredDocument) => item as unknown as OperationRecord).sort((left, right) => left.createdAt.localeCompare(right.createdAt) || left.fence - right.fence);
}

/** The workflow as the task read says it: where it stands, the block's words (redacted) and the limit a spending stop blocked it at, when one did (`workflowStopOf`: only for the block that stop made). */
function workflowViewOf(workflow: WorkflowSnapshot): NonNullable<TaskView["workflow"]> {
  const stop = workflowStopOf(workflow);
  return {
    definitionVersion: workflow.definitionVersion, path: workflow.path, stage: workflow.stage, state: workflow.state, revision: workflow.revision,
    ...(workflow.blockReason === undefined ? {} : { blockReason: redactBlockReason(workflow.blockReason, 500) }),
    ...(stop === undefined ? {} : { stop }),
  };
}

/** One run as the task read lists it, with the limit that stopped it (W-STOP) when one did. */
function operationViewOf(operation: OperationRecord): TaskView["operations"][number] {
  return { id: operation.id, kind: operation.kind, status: operation.status, ...(operation.workflowMode === undefined ? {} : { workflowMode: operation.workflowMode }), ...(operation.stopLimit === undefined ? {} : { stopLimit: operation.stopLimit }) };
}

/**
 * The task view's setup fields. W-PREP: a task whose own setup did not finish says so in one line (through the re-check's line, else the re-check's own line) and names the step that stopped it. G1205-246: a question
 * task (one that ended Answered, no code changed) never shows either: its answer needed a read of the code, not the project's install, so a setup that did not finish on it is no news to the person who asked.
 */
async function setupFieldsOf(deps: TaskFlowDeps, task: TaskRecord): Promise<{ setupRecheck?: string; setupFailure?: SetupFailureView }> {
  if (task.workflow?.outcome === "ANSWERED") return {};
  const setupRecheck = setupOutcomeNotice(task) ?? await setupRecheckLineOf(deps, task.project, task.taskId);
  return { ...(setupRecheck === undefined ? {} : { setupRecheck }), ...setupFailureField(task) };
}

export async function taskViewOf(deps: TaskFlowDeps, task: TaskRecord): Promise<TaskView> {
  const location = await locateWorkspace(deps, task.workspaceId);
  const workspace = fromDocument<WorkspaceRecord>(location?.workspace);
  const [pointer, operations] = location === undefined ? [undefined, []] : await Promise.all([
    deps.store.get(location.taskPointerKey()).then((item) => fromDocument<TaskPointerRecord>(item)),
    operationsAt(deps, location),
  ]);
  const pullRequests = await publicationSummaries(deps, location);
  const storedAssignment = taskFeatureOf(await deps.store.get(reportTaskFeatureKey(deps.companyId, task.taskId)), deps.companyId);
  const assignment = storedAssignment?.project === task.project ? storedAssignment : undefined;
  const resolved = new Map<string, NonNullable<ReturnType<typeof featureOf>>>();
  let featureId = assignment?.featureId;
  for (let hop = 0; featureId != null && hop <= 8; hop += 1) {
    const record = featureOf(await deps.store.get(reportFeatureKey(deps.companyId, featureId)), deps.companyId);
    if (record === undefined || resolved.has(featureId)) break;
    resolved.set(featureId, record);
    if (record.state !== "merged") break;
    featureId = record.mergedInto;
  }
  const featureRecord = assignment?.featureId == null ? undefined : resolveFeature(resolved, assignment.featureId);
  const derived = deriveTaskStatus({
    ...(task.closedAt === undefined ? {} : { closedAt: task.closedAt }),
    workspaceStatus: workspace?.status ?? "PREPARING",
    pointer,
    operations,
  });
  const workflow: WorkflowSnapshot | undefined = task.workflow;
  const owner = taskOwnerView(task);
  const setupFields = await setupFieldsOf(deps, task);
  return {
    taskId: task.taskId,
    ...pullRequests,
    ...(owner === undefined ? {} : { owner }),
    project: task.project,
    title: task.title,
    status: derived.status,
    ...taskStartupView(derived, workspace, operations),
    closing: derived.closing,
    workspaceId: task.workspaceId,
    startingRevision: task.startingRevision,
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
    ...(task.closedAt === undefined ? {} : { closedAt: task.closedAt }), ...await queueFieldsOf(deps, task),
    ...(workflow === undefined ? {} : { workflow: workflowViewOf(workflow) }),
    ...(derived.failure === undefined ? {} : { failure: derived.failure }),
    operations: operations.map(operationViewOf),
    ...setupFields,
    ...(task.environmentPin === undefined ? {} : { environment: task.environmentPin.map((pin) => ({ repo: pin.repo, state: pin.state, ...(pin.revision === undefined ? {} : { revision: pin.revision }) })) }),
    ...(assignment === undefined ? {} : { feature: assignment.featureId === null || featureRecord === undefined ? null : { id: featureRecord.id, name: featureRecord.name, source: assignment.source } }),
  };
}

export async function getTask(deps: TaskFlowDeps, caller: TaskCaller, taskId: string): Promise<TaskView> {
  return taskViewOf(deps, await loadOwnedTask(deps, caller, taskId));
}

/** The caller's own tasks, newest first (the index of `DEVELOPER#<person>`). */
export async function listTasks(deps: TaskFlowDeps, caller: TaskCaller, options: { limit?: number; cursor?: string } = {}): Promise<{ tasks: DeveloperTaskIndexRecord[]; cursor?: string }> {
  if (!OrgIdSchema.safeParse(deps.companyId).success || caller.principal.companyId !== deps.companyId) return { tasks: [] };
  const requested = options.limit ?? 50;
  if (!Number.isSafeInteger(requested) || requested < 1) throw agentXError("CONFIG_INVALID", "list limit is invalid");
  const limit = Math.min(requested, 200);
  const tasks: DeveloperTaskIndexRecord[] = [];
  let cursor = options.cursor;
  // At most ten page reads and 2,000 index rows per call. A bounded partial page always
  // carries the store's continuation when more rows may exist; no accepted row is skipped.
  for (let reads = 0; reads < 10; reads++) {
    const page = await deps.store.query({
      pk: taskIndexKey(caller.principal.personId, "", "").pk,
      sk: { op: "beginsWith", prefix: "TASK#" },
      descending: true,
      limit: limit - tasks.length,
      ...(cursor === undefined ? {} : { cursor }),
    });
    for (const item of page.items) {
      // A row with no stored company is no company's (#1650).
      if (item["entityType"] !== "WORKSPACE_COMPANY_POINTER" && item["orgId"] === deps.companyId) tasks.push(item as unknown as DeveloperTaskIndexRecord);
    }
    cursor = page.cursor;
    if (tasks.length === limit || cursor === undefined) break;
  }
  return { tasks, ...(cursor === undefined ? {} : { cursor }) };
}

async function publicationSummaries(deps: TaskFlowDeps, location: WorkspaceLocation | undefined): Promise<Pick<TaskView, "pullRequests">> {
  if (location === undefined) return {};
  const page = await deps.store.query({ pk: location.workspaceKey.pk, sk: { op: "beginsWith", prefix: "PULL_REQUEST#" }, limit: 32 });
  const rows = page.items.map(row => ({ repository: row["repository"], number: row["number"], url: row["url"], state: row["state"] }));
  const parsed = PullRequestSummarySchema.array().max(32).safeParse(rows);
  return parsed.success && parsed.data !== undefined && parsed.data.length > 0 ? { pullRequests: parsed.data } : {};
}

/** What the task view says of the queue (after the view, so the view's own lines stay where they are). */
export interface QueueViewFields {
  /** The task waits in its person's queue: its place in line and the titles ahead of it. */
  queue?: { position: number; words?: string; reason?: QueueReason; aheadOf: string[]; holding?: { taskId: string; sessionId?: string; title: string; needsPerson: boolean }[] };
  /** The task started from the queue (the notice "Your queued task started"). */
  queuedStart?: { queuedAt: string };
  /** A queued task stopped instead of started, with the reason. */
  queueStopped?: string;
  /** The task started from the queue under a per-task limit lowered while it waited: when it started, the limit it runs under, and the two sentences a client shows (the task page's, and a short line for its card). */
  limitLoweredWhileQueued?: { at: string; limitMicros?: number; words: string; cardWords: string };
}

/** What the task view carries of a place in line: the place, the sentence for the person whose line it is, the cause (`QueueReason`; a reader who is not the owner is told the cause's own sentence from it), who is ahead and who holds the places. */
export const queueOfPlace = (place: QueuedPlace): NonNullable<QueueViewFields["queue"]> => ({ position: place.position, words: place.words, reason: place.why.reason, aheadOf: place.aheadOf, ...(place.holding === undefined ? {} : { holding: place.holding }) });

/** Where a waiting task stands, that a task started from the queue, or why a queued task was stopped. */
async function queueFieldsOf(deps: TaskFlowDeps, task: TaskRecord): Promise<QueueViewFields> {
  const place = await queuePlaceOf(deps, task);
  return {
    ...(place === undefined ? {} : { queue: queueOfPlace(place) }),
    ...(task.queuedFrom === undefined ? {} : { queuedStart: { queuedAt: task.queuedFrom.at } }),
    ...(task.queueStopped === undefined ? {} : { queueStopped: task.queueStopped }),
    ...(task.limitLoweredWhileQueued === undefined ? {} : { limitLoweredWhileQueued: { ...task.limitLoweredWhileQueued, words: limitLoweredWords(task.limitLoweredWhileQueued.limitMicros), cardWords: limitLoweredCardWords(task.limitLoweredWhileQueued.limitMicros) } }),
  };
}

/**
 * The key under which a store that answers some reads from a short memo (`aws/task-record-memo.ts`: a task record read in the last few seconds of the same pass) hands out a reader that always asks the store. A read a
 * decision is made from (the task is closed or stopped, the pull request is marked ready, its Check is finished) uses it (`readTaskFresh`), so it is never seconds behind another writer (a person's stop, the worker's callback).
 */
export const FRESH_READS: unique symbol = Symbol.for("rovara.store.freshReads");
/** The task as the store holds it now, never a memo's earlier answer. A store without a memo is read as it is. */
export async function readTaskFresh(deps: Pick<TaskFlowDeps, "store">, taskId: string): Promise<TaskRecord | undefined> {
  const fresh = Reflect.get(deps.store, FRESH_READS) as Pick<TaskFlowDeps["store"], "get"> | undefined;
  return fromDocument<TaskRecord>(await (fresh ?? deps.store).get(taskKey(taskId)));
}
