// The three moments the milestone hook does not write for any task, written as milestones so the ticket updates handler hears them with the hook's own claims and retries:
//   - `started`: intake started a task from a ticket (called after the start, by the intake wiring);
//   - `plan_ready`: the task's plan waits for review (PLAN_REVIEW / WAITING), read from the task after its session's summary changed; one per workflow revision;
//   - `closed`: the task ended without a merge (a merge has its own `merged` milestone).
// Each is written only for a task whose session follows a ticket (a `tracker_item` binding), so no other task gains an item. The milestone names no session, so nothing is added to the session's
// timeline. Every function here is best effort and never throws: the work it follows stands without it.
import { QUEUED_PLAIN_WORDS, type DocumentStore, type OrgId } from "@agentx/contracts";
import { taskKey } from "../task-flow/keys.js";
import type { CodeMilestones } from "../merge/seams.js";
import { sessionBindingsOf } from "../sessions/bindings.js";
import type { SessionChange } from "../sessions/summary.js";
import { LIMIT_CHANGED_PLAIN, queueStoppedWithoutAmounts } from "../task-flow/task-queue-read.js";

export interface MomentTable {
  store: Pick<DocumentStore, "get" | "getMany" | "transact">;
  milestones: Pick<CodeMilestones, "items" | "deliver">;
  now: () => number;
  log?: ((event: string, fields: Record<string, unknown>) => void) | undefined;
  /**
   * Another reason to write these moments for a session besides a ticket: a chat thread the task was started from, which is told the plan, the pull request and the end (`core/channel/thread-notices.ts`). Absent: only a ticket
   * counts. A failure is a failure of the best-effort write, which is logged and never thrown.
   */
  follows?: ((orgId: OrgId, sessionId: string) => Promise<boolean>) | undefined;
  /** HW5: false = a ticket binding is no reason to write a moment (only `follows` is), for a host that wants the chat thread's moments and not the ticket's. Default true: a ticket counts, as before. */
  ticketBindings?: boolean | undefined;
  /** HW5: the company this table serves; a task of another company is never written for (defence in depth: the host's scan is already the company's). Absent: no check, as before. */
  companyId?: OrgId | undefined;
}

const errorName = (error: unknown): string => (error instanceof Error ? error.name : "unknown");
const log = (table: MomentTable, event: string, fields: Record<string, unknown>): void => table.log?.(event, fields);

async function followsTicket(table: MomentTable, orgId: OrgId, sessionId: string | undefined): Promise<boolean> {
  if (table.ticketBindings !== false && (await sessionBindingsOf(table.store, orgId, sessionId)).some((binding) => binding.kind === "tracker_item")) return true;
  return sessionId !== undefined && table.follows !== undefined && (await table.follows(orgId, sessionId)) === true;
}

async function writeMoment(table: MomentTable, input: { kind: "started" | "plan_ready" | "closed"; orgId: OrgId; taskId: string; n: number; text: string; definitionVersion?: string }): Promise<void> {
  const items = table.milestones.items({ kind: input.kind, orgId: input.orgId, taskId: input.taskId, at: new Date(table.now()).toISOString(), text: input.text }, input.n,
    input.definitionVersion === undefined ? {} : { definitionVersion: input.definitionVersion });
  if (items.length === 0) return;
  // Already written (the same moment again): nothing more to write, and the delivery below tells whoever has not heard it.
  await table.store.transact(items);
  await table.milestones.deliver(input.taskId);
}

/** Intake started a task from a ticket. */
export async function noteTicketTaskStarted(table: MomentTable, input: { orgId: OrgId; taskId: string; sessionId?: string | undefined; /** The task waits in its person's queue: the ticket hears that, not that work started. */ queued?: boolean | undefined; /** The sentence that says where it waits and why (`queuedWords`); absent: the plain queued sentence. */ queuedWords?: string | undefined }): Promise<void> {
  try {
    if (!await followsTicket(table, input.orgId, input.sessionId)) return;
    await writeMoment(table, { kind: "started", orgId: input.orgId, taskId: input.taskId, n: 1, text: input.queued === true ? (input.queuedWords !== undefined && isTicketQueuedWords(input.queuedWords) ? input.queuedWords : TICKET_QUEUED_WORDS) : "Rovara started work from the ticket." });
  } catch (error) {
    log(table, "ticket_update.started_not_noted", { taskId: input.taskId, error: errorName(error) });
  }
}

/** The words a ticket hears of a task that waits in its person's queue and was not told why: the plain queued sentence (`QUEUED_PLAIN_WORDS`). A task whose answer said why is told that sentence instead ("Queued (2nd in line). ...", `queuedWords`). */
export const TICKET_QUEUED_WORDS = QUEUED_PLAIN_WORDS;
/** Whether a `started` milestone's text is a queued sentence: the plain one, or "Queued (2nd in line). ..." (the update handler writes these exact sentences, cleaned; any other text is the ordinary started line). */
export const isTicketQueuedWords = (text: string | undefined): boolean => text === TICKET_QUEUED_WORDS || (text !== undefined && /^Queued \(\d+(?:st|nd|rd|th) in line\)\. /u.test(text));
export const TICKET_QUEUE_STOPPED_PREFIX = "Didn't start";
/** The closing words of a "didn't start" post: that nothing was spent (not an amount, so safe for everyone), and where the rest is (the amounts are on the task's page, for the people who may see them). */
export const QUEUE_STOPPED_OPEN_TASK = "Nothing was spent. Open the task to see details.";
/** Code's reason a queued task was stopped, as a line may carry it: no control characters or markup, one space between words, at most 300 characters, no closing full stop. Undefined when nothing is left. */
export function cleanQueueReason(reason: string | undefined): string | undefined {
  if (reason === undefined) return undefined;
  const clean = Array.from(reason.replace(/[\p{Cc}\p{Cf}<>@[\]`*_~#|!]/gu, " ").replace(/\s+/gu, " ").trim()).slice(0, 300).join("").replace(/[.\s]+$/u, "");
  return clean === "" ? undefined : clean;
}

/**
 * The words a shared place (a chat thread, a ticket) is told when a queued task did not start. Everyone in that place reads it, including people who may not see money, so it never carries an amount: the known limit
 * sentence is told without its two amounts, any other reason with an amount says only that a limit changed. The amounts stay on the task's page, for the viewers who may see them.
 */
export function queueStoppedSharedWords(reason: string | undefined): string {
  const plain = reason === undefined ? undefined : cleanQueueReason(queueStoppedWithoutAmounts(reason));
  const safe = plain !== undefined && /\$/u.test(plain) ? LIMIT_CHANGED_PLAIN : plain;
  return `${TICKET_QUEUE_STOPPED_PREFIX}${safe === undefined ? "" : `: ${safe}`}. ${QUEUE_STOPPED_OPEN_TASK}`;
}

/**
 * A task that waited in its person's queue left it: it started (the ordinary `started` line, and the ticket's status move), or it was stopped at the re-check instead (one comment with the reason, no status move). Each is a
 * milestone of its own (`started` 2 and 3; the queued line is `started` 1), so a ticket hears each once. Never throws.
 */
export async function noteTicketQueueEnded(table: MomentTable, input: { orgId: OrgId; taskId: string; sessionId?: string | undefined; kind: "started" | "stopped"; reason?: string | undefined }): Promise<void> {
  try {
    if (!await followsTicket(table, input.orgId, input.sessionId)) return;
    if (input.kind === "started") await writeMoment(table, { kind: "started", orgId: input.orgId, taskId: input.taskId, n: 2, text: "Rovara started work from the ticket." });
    else await writeMoment(table, { kind: "started", orgId: input.orgId, taskId: input.taskId, n: 3, text: queueStoppedSharedWords(input.reason) });
  } catch (error) {
    log(table, "ticket_update.queue_end_not_noted", { taskId: input.taskId, kind: input.kind, error: errorName(error) });
  }
}

/** After a session's summary changed: a task whose plan now waits for review gets its `plan_ready` moment (one per workflow revision). */
export async function noteTicketPlanReady(table: MomentTable, taskId: string): Promise<void> {
  try {
    const task = await table.store.get(taskKey(taskId));
    const workflow = task?.["workflow"] as { stage?: unknown; state?: unknown; revision?: unknown; definitionVersion?: unknown } | undefined;
    const orgId = task?.["orgId"] ?? task?.["companyId"];
    if (table.companyId !== undefined && orgId !== table.companyId) return;
    if (typeof orgId !== "string" || workflow?.stage !== "PLAN_REVIEW" || workflow.state !== "WAITING" || typeof workflow.revision !== "number" || typeof workflow.definitionVersion !== "string" || task?.["closedAt"] !== undefined) return;
    if (!await followsTicket(table, orgId, typeof task?.["sessionId"] === "string" ? task["sessionId"] : undefined)) return;
    await writeMoment(table, { kind: "plan_ready", orgId: orgId, taskId, n: workflow.revision, text: "The plan is ready for review.", definitionVersion: workflow.definitionVersion });
  } catch (error) {
    log(table, "ticket_update.plan_not_noted", { taskId, error: errorName(error) });
  }
}

/** A task that ended without a merge is the `closed` moment. Never throws. */
export async function noteTicketTaskClosed(table: MomentTable, input: { orgId: OrgId; taskId: string; sessionId: string }): Promise<void> {
  try {
    if (!await followsTicket(table, input.orgId, input.sessionId)) return;
    await writeMoment(table, { kind: "closed", orgId: input.orgId, taskId: input.taskId, n: 1, text: "The task was closed." });
  } catch (error) {
    log(table, "ticket_update.closed_not_noted", { taskId: input.taskId, error: errorName(error) });
  }
}

/**
 * The hook for a committed session summary change (`SummaryDependencies.onChange`): a task session that follows a ticket, whose plan now waits, or that ended closed, gets that moment. A session of no task
 * or of no ticket costs one read and writes nothing.
 */
export function ticketMomentsOnChange(table: MomentTable): (change: SessionChange) => Promise<void> {
  return async (committed) => {
    const subject = committed.session.subject;
    if (subject.kind !== "task") return;
    const state = committed.summary.display?.state;
    if (state === "needs_you") await noteTicketPlanReady(table, subject.taskId);
    // A merge has its own milestone; a session that ended as `closed` was closed by its owner or by a run's own end.
    else if (state === "closed" && committed.ended) await noteTicketTaskClosed(table, { orgId: committed.orgId, taskId: subject.taskId, sessionId: committed.sessionId });
  };
}
