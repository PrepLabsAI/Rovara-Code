// Lane L9-wire: the task as the clients read it (`DeveloperTaskView`, which the MCP tools and the CLI parse), over the task flow's own smaller view (L6a's `TaskView`). Only what the records
// hold is filled; the optional parts (events, summary, proof, evidence, testing, run limits) are left out until their lanes are wired.
import { shareView } from "../../developer/task-records.js";
import { clientNameOfRecord, queuedWords, withRedactedBlockReason, type TaskMoneyV1, type ObjectStorage } from "@agentx/contracts";
import type { DeveloperTaskListItem } from "@agentx/contracts";
import { loadWorkflowDocument } from "../../developer/plan-document-reader.js";
import { textReaderOf } from "../../core/build-step/plan-input.js";
import { waitingDocumentDigest } from "../../core/decisions/workflow-subject.js";
import type { TaskView } from "../../core/task-flow/reads.js";
import { limitLoweredPlain, queueStoppedWithoutAmounts } from "../../core/task-flow/task-queue-read.js";
import { withoutDesignReviewMoney } from "../../core/task-flow/money-view.js";
import type { TaskRecord } from "../../core/task-flow/records.js";

/** The plan text a client may read: the waiting document, cut to what the tools carry (the whole document is on the local page). */
const PLAN_CONTENT_MAX_BYTES = 32_768;

/** What the task view says of the second review: the lines, and whether the owner must acknowledge on the task page. The acknowledgement is the owner's act on the local page, never a token's. */
export interface SecondReviewViewPart { lines: string[]; needsAcknowledgement: boolean; acknowledged: boolean }

function taskSharingView(task: TaskRecord) {
  return { shared: task.shared === true, ...(task.share === undefined ? {} : { share: shareView(task.share) }) };
}

function taskPullRequestsView(view: TaskView) {
  return view.pullRequests === undefined ? {} : { pullRequests: view.pullRequests };
}

/**
 * The place in line as THIS reader may see it: the titles ahead are the starter's own other waiting tasks (any project, shared or not), so only the person whose line it is reads them; anyone else sees the place alone.
 */
export function queueForReader(queue: TaskView["queue"], readerIsStarter: boolean): TaskView["queue"] {
  if (queue === undefined || readerIsStarter) return queue;
  // Another reader is told the cause in words that say nothing of the owner's own tasks (`queuedWords`, others), never the owner's sentence.
  const words = queue.reason === undefined ? queue.words : queuedWords(queue.position, { reason: queue.reason }, true);
  return { position: queue.position, ...(words === undefined ? {} : { words }), ...(queue.reason === undefined ? {} : { reason: queue.reason }), aheadOf: [] };
}

/**
 * A queued task's fields on the task read. `queue` keeps the shape released clients parse strictly (place, words, tasks ahead, and the holders without their session); the cause and the holders with their session are fields of their own
 * (`queueReason`, `queueHolders`), which a client that does not know them ignores.
 */
export function queueFields(queue: TaskView["queue"]): { queue?: Record<string, unknown>; queueReason?: string; queueHolders?: unknown[] } {
  if (queue === undefined) return {};
  const holding = queue.holding?.map(({ taskId, title, needsPerson }) => ({ taskId, title, needsPerson }));
  return {
    queue: { position: queue.position, ...(queue.words === undefined ? {} : { words: queue.words }), aheadOf: queue.aheadOf, ...(holding === undefined ? {} : { holding }) },
    ...(queue.reason === undefined ? {} : { queueReason: queue.reason }),
    ...(queue.holding === undefined ? {} : { queueHolders: queue.holding }),
  };
}

/** Whether this reader is the person whose queue the task waits in (the task's starter: the queue is theirs). */
export const readsOwnQueue = (task: Pick<TaskRecord, "developerId" | "provider">, principal: { personId: string; provider: string }): boolean =>
  task.developerId === principal.personId && task.provider === principal.provider;

/** The queue words that carry money: the stop reason (the limit and the estimate in dollars) without its amounts, and the lowered limit with its amount only for a reader who may see the task's money (as `money` and `runEstimate`); any other reader gets the same two sentences without amounts and no limit. */
function queueMoneyFields(view: TaskView, revealMoney: boolean): { queueStopped?: string; limitLoweredWhileQueued?: TaskView["limitLoweredWhileQueued"] } {
  return {
    ...(view.queueStopped === undefined ? {} : { queueStopped: revealMoney ? view.queueStopped : queueStoppedWithoutAmounts(view.queueStopped) }),
    ...(view.limitLoweredWhileQueued === undefined ? {} : { limitLoweredWhileQueued: revealMoney ? view.limitLoweredWhileQueued : limitLoweredPlain(view.limitLoweredWhileQueued.at) }),
  };
}

export async function developerTaskView(task: TaskRecord, view: TaskView, blobs: ObjectStorage, secondReview?: SecondReviewViewPart, money?: TaskMoneyV1, revealMoney = false, readerIsStarter = false): Promise<Record<string, unknown>> {
  const workflow = task.workflow;
  let planContent: string | undefined;
  if (workflow !== undefined && workflow.stage === "PLAN_REVIEW" && workflow.state === "WAITING") {
    const digest = waitingDocumentDigest(workflow);
    const artifact = workflow.artifacts.filter((candidate) => candidate.sha256 === digest).at(-1);
    // Only bytes that match the digest the approval binds are handed to a client.
    // A structured plan is given as its Markdown copy (derived from the checked document, never stored); a Markdown plan as it was saved.
    const loaded = artifact === undefined ? undefined : await loadWorkflowDocument(textReaderOf(blobs), artifact, { answers: "recommended" }).catch(() => undefined);
    if (loaded !== undefined) planContent = loaded.markdown.slice(0, PLAN_CONTENT_MAX_BYTES);
  }
  return JSON.parse(JSON.stringify({
    taskId: task.taskId, ...(!revealMoney || money === undefined ? {} : { money }), ...(view.owner === undefined ? {} : { owner: view.owner }), ...taskPullRequestsView(view), title: task.title, project: task.project, status: view.status, startingRevision: task.startingRevision, client: clientNameOfRecord(task), startedFrom: clientNameOfRecord(task), ...taskSharingView(task),
    startupReason: view.startupReason,
    ...(view.feature === undefined ? {} : { feature: view.feature }),
    ...(view.closing ? { closing: true } : {}),
    ...queueFields(queueForReader(view.queue, readerIsStarter)), queuedStart: view.queuedStart,
    ...queueMoneyFields(view, revealMoney),
    createdAt: task.createdAt, updatedAt: task.updatedAt, events: [],
    ...(workflow === undefined ? {} : { workflow: withRedactedBlockReason({ ...withoutDesignReviewMoney(workflow, revealMoney), ...(planContent === undefined ? {} : { planContent }) }) }),
    ...(view.failure === undefined ? {} : { failure: view.failure }),
    ...(view.setupRecheck === undefined ? {} : { setupRecheck: view.setupRecheck }),
    setupFailure: view.setupFailure, // the step that stopped the task's own setup; undefined drops out below
    environment: view.environment, // undefined drops out below
    ...(task.sessionId === undefined ? {} : { sessionId: task.sessionId }),
    // What the run is expected to cost (kept with the plan), for the tools and the CLI.
    // `updatedAfterPlanning` stays on the server (the card and the plan page say it): the view's `runEstimate` is a strict object, so a CLI or tool from before the field would refuse the whole task.
    ...(!revealMoney || task.runEstimate === undefined ? {} : { runEstimate: { ...task.runEstimate, updatedAfterPlanning: undefined } }),
    ...(secondReview === undefined || secondReview.lines.length === 0 ? {} : { secondReview: { ...secondReview, ...(secondReview.needsAcknowledgement && !secondReview.acknowledged ? { canAcknowledge: true } : {}) } }),
  })) as Record<string, unknown>;
}

export function developerTaskListItem(row: { taskId: string; title: string; project: string; status: string; shared?: boolean; createdAt: string; updatedAt: string; sessionId?: string }): DeveloperTaskListItem {
  return JSON.parse(JSON.stringify({ taskId: row.taskId, title: row.title, project: row.project, status: row.status, shared: row.shared === true, createdAt: row.createdAt, updatedAt: row.updatedAt, ...(row.sessionId === undefined ? {} : { sessionId: row.sessionId }) })) as DeveloperTaskListItem;
}
