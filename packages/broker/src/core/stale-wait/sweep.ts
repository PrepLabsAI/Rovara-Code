// A task that waits on a person for days (core/stale-wait). The waits that park a task's place (core/task-flow/waits-on-person.ts: blocked, a plan or questions waiting for the owner, a pull request waiting for review or merge)
// could last for ever. This sweep reminds the owner after 1 and 3 days (the "needs you" notices: the thread the task started in, the inbox, email), sends a notice 24 hours before the close, and after 14 days closes the task through the
// normal close path WITH its open Rovara pull request (the branch stays, so the pull request can be reopened) - but never a task whose work may not be published: that one gets one last reminder instead.
//
//   - Reads are bounded: up to `STALE_WAIT_PAGES_PER_PASS` pages of the company's open sessions a pass (`STALE_WAIT_PAGE` each) and the time budget, the place kept in the store between passes (a deployed schedule is a different function instance each time), and one task read each.
//   - Idempotent: every notice is one NOTIFY row per task, wait revision and step, written only while absent, BEFORE the notice is told; a revision that moves (a person answered, a new wait began) starts the clock again.
//   - Design review keeps its own timings (core/design-review/wait.ts): a review's wait is never judged here.
//   - NOTHING HERE APPROVES, ANSWERS OR DECIDES. The close is the one thing it does, and only after the notice stood for its lead time and the unpublished-work check passed.
import { AgentXError, INDEX_EXPIRY_ATTRIBUTE, change, companyScoped, designWaitOf, openAgentSessionKey, sessionEventId, when, type AgentSessionRecord, type DocumentStore, type StoredDocument } from "@agentx/contracts";
import { attentionKindOf } from "../notifier/web-drain.js";
import type { PeopleOf } from "../notifier/web-people.js";
import { staleWaitClosedWords, type StaleWaitNote } from "../notify/stale-wait-words.js";
import { SessionStore } from "../sessions/store.js";
import { closeLoadedTask } from "../task-flow/close.js";
import { retryPullRequestCloses } from "../task-flow/close-pull-request-retry.js";
import { openRovaraPullRequests } from "../task-flow/close-pull-requests.js";
import type { TaskFlowDeps } from "../task-flow/deps.js";
import { readTask } from "../task-flow/reads.js";
import type { TaskRecord } from "../task-flow/records.js";
import { log } from "../task-flow/support.js";
import { waitsOnPerson } from "../task-flow/waits-on-person.js";
import { confirmedOpenOnly, publishedWorkCheck } from "./published-work.js";
import { tellStaleWait } from "./tell.js";
import { STALE_WAIT_TIMINGS, staleWaitDue, type StaleWaitStep, type StaleWaitTimings } from "./timings.js";

/** Most pages (of `STALE_WAIT_PAGE` sessions) one pass reads: 2,000 sessions, so 96 passes a day cover about 190,000 session reads, ten times a 20,000-session company's open list. */
export const STALE_WAIT_PAGES_PER_PASS = 20;
/** The open sessions one page looks at. Each is one task read (two or three more when it is due something). */
export const STALE_WAIT_PAGE = 100;
/** What a pass leaves of its time for its own end (the place it keeps). */
const EXIT_MARGIN_MS = 2_000;
export const STALE_WAIT_NOTIFY_PREFIX = "STALE_WAIT_NOTIFY#";
/** Who the audit and the session's timeline name for the close: the sweep, not a person. */
export { publishedWorkCheck };
export const STALE_WAIT_ACTOR = "stale-wait";

export const staleWaitNotifyKey = (taskId: string, revision: number, step: StaleWaitStep): { pk: string; sk: string } => ({ pk: `DEVTASK#${taskId}`, sk: `${STALE_WAIT_NOTIFY_PREFIX}${String(revision)}#${step.replace(":", "-")}` });
/** A notice row is kept this long after the wait that wrote it ended (the task closed, or its workflow moved on): then the store's expiry removes it. */
const NOTICE_KEEP_AFTER_END_SECONDS = 30 * 86_400;
/** While the wait goes on its rows must stay (a row that expired would send the same reminder again): a backstop for a task that is closed by someone else, or never again looked at. */
const NOTICE_KEEP_BACKSTOP_SECONDS = 400 * 86_400;
/** A notice row claimed but not queued this long ago is given back (the pass that claimed it died). */
const UNQUEUED_RETRY_MS = 10 * 60_000;
export const staleWaitScanKey = (companyId: string): { pk: string; sk: string } => ({ pk: companyScoped(companyId, "STALE_WAIT_SCAN"), sk: "CURSOR" });

export interface StaleWaitPorts {
  flow: TaskFlowDeps;
  /** Another set of timings (a test, a later company setting). Default: the constants (`STALE_WAIT_TIMINGS`). */
  timings?: StaleWaitTimings | undefined;
  /** The time this pass may use (ms). Default: no limit beyond the page. */
  budgetMs?: number | undefined;
  /** The task's People, when the host keeps them (see `sessionPeople`). Absent: the owner and the people the session names. */
  peopleOf?: PeopleOf | undefined;
  pageSize?: number | undefined;
  /** Most pages one pass reads. Default: `STALE_WAIT_PAGES_PER_PASS`. */
  maxPages?: number | undefined;
}

export type StaleWaitOutcome = "gone" | "design_review" | "none" | "reminded" | "noticed" | "already_sent" | "no_route" | "closed" | "skipped_unpublished" | "stale" | "final_sent";

export interface StaleWaitCounts { read: number; reminded: number; noticed: number; closed: number; skippedUnpublished: number; failed: number; pullRequestsRetried: number }

/**
 * The one pass: pages of open sessions, each session settled, until the list ends, the time budget is used or `STALE_WAIT_PAGES_PER_PASS` pages were read (a bound on one pass's work). The place is kept in the store, so the next
 * pass goes on where this one stopped and a long list is covered over several passes. Never throws for one task: a task that fails is logged by code and looked at again next time.
 */
export async function sweepStaleWaits(ports: StaleWaitPorts): Promise<StaleWaitCounts> {
  const { flow } = ports;
  const clock = (): number => (flow.now?.() ?? new Date()).getTime();
  const deadline = ports.budgetMs === undefined ? Number.POSITIVE_INFINITY : clock() + Math.max(0, ports.budgetMs - EXIT_MARGIN_MS);
  const counts: StaleWaitCounts = { read: 0, reminded: 0, noticed: 0, closed: 0, skippedUnpublished: 0, failed: 0, pullRequestsRetried: 0 };
  const cursorKey = staleWaitScanKey(flow.companyId);
  let cursor = await readCursor(flow.store, flow.companyId);
  for (let pages = 0; pages < (ports.maxPages ?? STALE_WAIT_PAGES_PER_PASS); pages += 1) {
    const page = await readPage(ports, cursorKey, cursor);
    if (page === undefined) return { ...counts, failed: 1 };
    // The place moves on only past a page that was settled whole; a page cut short by the time is read again (every step is idempotent).
    if (!(await settlePage(ports, page.items, counts, deadline, clock))) break;
    cursor = page.cursor;
    // The end of the list: the next pass starts again at the top.
    if (cursor === undefined || clock() >= deadline) break;
  }
  await keepCursor(flow.store, cursorKey, flow.companyId, cursor, clock());
  // The pull-request step of closes that asked for it and did not finish (the process died after the close, or the code host failed): tried again, bounded (close-pull-request-retry.ts).
  counts.pullRequestsRetried = (await retryPullRequestCloses(flow, clock())).tried;
  return counts;
}

/** Every session of one page, settled. False when the time ran out first (the page is then read again). */
async function settlePage(ports: StaleWaitPorts, items: readonly StoredDocument[], counts: StaleWaitCounts, deadline: number, clock: () => number): Promise<boolean> {
  for (const row of items) {
    if (clock() >= deadline) return false;
    counts.read += 1;
    try {
      tally(counts, await settleStaleWait(ports, row, clock()));
    } catch (error) {
      counts.failed += 1;
      log(ports.flow, { event: "task_flow.stale_wait_failed", error: error instanceof Error ? error.name : "unknown" });
    }
  }
  return true;
}

/** One page of the open sessions. A place the store no longer knows starts again from the top next time. */
async function readPage(ports: StaleWaitPorts, cursorKey: { pk: string; sk: string }, cursor: string | undefined): Promise<Awaited<ReturnType<DocumentStore["query"]>> | undefined> {
  const { flow } = ports;
  try {
    return await flow.store.query({ pk: openAgentSessionKey(flow.companyId, "x").pk, sk: { op: "beginsWith", prefix: `${flow.companyId}#` }, limit: ports.pageSize ?? STALE_WAIT_PAGE, ...(cursor === undefined ? {} : { cursor }) });
  } catch (error) {
    await flow.store.delete({ key: cursorKey }).catch(() => undefined);
    log(flow, { event: "task_flow.stale_wait_sweep_failed", step: "read", error: error instanceof Error ? error.name : "unknown" });
    return undefined;
  }
}

function tally(counts: StaleWaitCounts, outcome: StaleWaitOutcome): void {
  if (outcome === "reminded") counts.reminded += 1;
  else if (outcome === "noticed") counts.noticed += 1;
  else if (outcome === "closed") counts.closed += 1;
  else if (outcome === "skipped_unpublished") counts.skippedUnpublished += 1;
}

async function readCursor(store: Pick<DocumentStore, "get">, companyId: string): Promise<string | undefined> {
  const row = await store.get(staleWaitScanKey(companyId)).catch(() => undefined);
  return row?.["entityType"] === "STALE_WAIT_SCAN" && row["orgId"] === companyId && typeof row["cursor"] === "string" ? row["cursor"] : undefined;
}

async function keepCursor(store: Pick<DocumentStore, "put" | "delete">, key: { pk: string; sk: string }, companyId: string, cursor: string | undefined, nowMs: number): Promise<void> {
  if (cursor === undefined) { await store.delete({ key }).catch(() => undefined); return; }
  await store.put({ item: { ...key, entityType: "STALE_WAIT_SCAN", orgId: companyId, cursor, updatedAt: new Date(nowMs).toISOString(), [INDEX_EXPIRY_ATTRIBUTE]: Math.floor(nowMs / 1000) + 3 * 86_400 } }).catch(() => undefined);
}

/** The task an open-session row names: its own stamp, else the session's subject. */
async function taskIdOf(flow: TaskFlowDeps, row: StoredDocument): Promise<string | undefined> {
  if (row["orgId"] !== flow.companyId || typeof row["sessionId"] !== "string") return undefined;
  if (typeof row["taskId"] === "string" && /^[0-9a-f-]{36}$/u.test(row["taskId"])) return row["taskId"];
  const session = await new SessionStore(flow.store).get(flow.companyId, row["sessionId"]).catch(() => undefined);
  return session?.subject.kind === "task" ? session.subject.taskId : undefined;
}

/** One listed session: what its task is doing now decides everything; the row only said the session is open. */
async function settleStaleWait(ports: StaleWaitPorts, row: StoredDocument, nowMs: number): Promise<StaleWaitOutcome> {
  const { flow } = ports;
  const taskId = await taskIdOf(flow, row);
  if (taskId === undefined) return "gone";
  return settleTaskWait(ports, taskId, nowMs);
}

const isOpen = (task: TaskRecord, companyId: string): boolean => task.companyId === companyId && task.closedAt === undefined && task.closeOperationId === undefined && task.queued === undefined;

/** One task's wait, judged now. Exported for the tests. */
export async function settleTaskWait(ports: StaleWaitPorts, taskId: string, nowMs: number): Promise<StaleWaitOutcome> {
  const { flow } = ports;
  const timings = ports.timings ?? STALE_WAIT_TIMINGS;
  const task = await readTask(flow, taskId);
  const workflow = task?.workflow;
  if (task === undefined || workflow === undefined || !isOpen(task, flow.companyId) || task.sessionId === undefined || !waitsOnPerson(workflow)) return "gone";
  // A design review's wait has its own reminders, park and close (core/design-review/wait.ts): never judged here.
  if (designWaitOf(workflow) !== undefined) return "design_review";
  const since = Date.parse(workflow.updatedAt);
  if (!Number.isFinite(since)) return "none";
  const age = nowMs - since;
  let due = staleWaitDue(age, undefined, nowMs, timings);
  if (due.kind === "notice") {
    const gate = await closingGate(flow, taskId, workflow.revision, age, nowMs, timings);
    if (gate === "wait") return "already_sent";
    if (gate !== undefined) due = gate;
  }
  if (due.kind === "none") return "none";
  if (due.kind === "remind") return sendNotice(ports, task, workflow.revision, `remind:${String(due.days)}` as StaleWaitNote, nowMs);
  if (due.kind === "notice") return noticeOrFinal(ports, task, workflow.revision, nowMs);
  return closeStaleTask(ports, task, workflow.revision, nowMs);
}

/**
 * The notice may already have gone (an earlier pass): the close is due only after it stood for its lead time, and that runs from when the notice was QUEUED (`queuedAt`, written after the queue took it). A row that was claimed but
 * never queued (the pass died between the two) is given back after a few minutes, so the notice goes again and the close waits for it. `undefined`: no notice row yet; "wait": a fresh claim, left alone.
 */
async function closingGate(flow: TaskFlowDeps, taskId: string, revision: number, age: number, nowMs: number, timings: StaleWaitTimings): Promise<ReturnType<typeof staleWaitDue> | "wait" | undefined> {
  const closingKey = staleWaitNotifyKey(taskId, revision, "closing");
  const sent = await flow.store.get(closingKey);
  if (sent === undefined) return undefined;
  const queuedAt = sent["queuedAt"];
  if (typeof queuedAt === "string") return Number.isFinite(Date.parse(queuedAt)) ? staleWaitDue(age, Date.parse(queuedAt), nowMs, timings) : undefined;
  const claimed = typeof sent["at"] === "string" ? Date.parse(sent["at"]) : Number.NaN;
  if (!Number.isFinite(claimed) || nowMs - claimed < UNQUEUED_RETRY_MS) return "wait";
  await flow.store.delete({ key: closingKey, condition: when.present() }).catch(() => undefined);
  return undefined;
}

/**
 * The notice that the task closes tomorrow goes only to a task that WOULD close: the published-work check runs first. A task it cannot show to be published gets the honest final reminder at once (it will not be closed), never "closes tomorrow".
 */
async function noticeOrFinal(ports: StaleWaitPorts, task: TaskRecord, revision: number, nowMs: number): Promise<StaleWaitOutcome> {
  const { flow } = ports;
  if ((await flow.store.get(staleWaitNotifyKey(task.taskId, revision, "final"))) !== undefined) return "final_sent";
  const check = await publishedWorkCheck(flow, task);
  return check === "clean" ? sendNotice(ports, task, revision, "closing", nowMs) : finalInstead(ports, task, revision, nowMs, check);
}

/** The last reminder of a task that is not closed (its work is, or may be, unpublished), once per wait revision, with its log line. */
async function finalInstead(ports: StaleWaitPorts, task: TaskRecord, revision: number, nowMs: number, reason: "unpublished" | "unchecked"): Promise<StaleWaitOutcome> {
  const sent = await sendNotice(ports, task, revision, "final", nowMs);
  if (sent === "reminded") log(ports.flow, { event: "task_flow.stale_close_skipped_unpublished", taskId: task.taskId, revision, reason });
  return sent === "reminded" ? "skipped_unpublished" : sent === "already_sent" ? "final_sent" : sent;
}

/** One notice, once: its row first (only while absent), then the notice through the notifier (`tellStaleWait`). A notice that could not be told gives its row back, so the next pass tries again. */
async function sendNotice(ports: StaleWaitPorts, task: TaskRecord, revision: number, step: StaleWaitStep, nowMs: number): Promise<StaleWaitOutcome> {
  const { flow } = ports;
  const key = staleWaitNotifyKey(task.taskId, revision, step);
  const at = new Date(nowMs).toISOString();
  // A wait the notices do not tell anyone about now (a pull request still being checked) writes nothing at all: no row to give back, and the next pass looks again.
  const live = await sessionOf(flow, task);
  if (live === undefined || attentionKindOf(live.summary) === undefined) return "no_route";
  const written = await flow.store.put({ item: { ...key, entityType: "STALE_WAIT_NOTIFY", schemaVersion: 1, taskId: task.taskId, workflowRevision: revision, step, at, orgId: flow.companyId, [INDEX_EXPIRY_ATTRIBUTE]: Math.floor(nowMs / 1000) + NOTICE_KEEP_BACKSTOP_SECONDS }, condition: when.absent() });
  if (!written.applied) return "already_sent";
  const session = live;
  const told = await tellStaleWait(flow, ports.peopleOf, { session, note: step, revision });
  if (told === 0) {
    await flow.store.delete({ key, condition: when.present() }).catch(() => undefined);
    return "no_route";
  }
  await expireNoticeRows(flow, task.taskId, revision, nowMs);
  await flow.store.update({ key, ops: [change.set("queuedAt", new Date(nowMs).toISOString())], condition: when.present() }).catch(() => undefined);
  log(flow, step === "closing" ? { event: "task_flow.stale_wait_close_notice", taskId: task.taskId, revision } : step === "final" ? { event: "task_flow.stale_wait_final_reminder", taskId: task.taskId, revision } : { event: "task_flow.stale_wait_reminded", taskId: task.taskId, revision, step });
  return step === "closing" ? "noticed" : "reminded";
}

async function sessionOf(flow: TaskFlowDeps, task: TaskRecord): Promise<AgentSessionRecord | undefined> {
  if (task.sessionId === undefined) return undefined;
  const session = await new SessionStore(flow.store).get(flow.companyId, task.sessionId).catch(() => undefined);
  return session?.subject.kind === "task" && session.subject.taskId === task.taskId ? session : undefined;
}

/**
 * The close, after the notice stood for its lead time. Through the normal close path (`closeLoadedTask`, as a merge's close and the design review's) and with the task's open Rovara pull request closed after it (`closePullRequests`):
 * the branch stays. A task whose work is not shown to be published is NOT closed: its one last reminder goes (once per wait revision) and `task_flow.stale_close_skipped_unpublished` is logged.
 */
async function closeStaleTask(ports: StaleWaitPorts, task: TaskRecord, revision: number, nowMs: number): Promise<StaleWaitOutcome> {
  const { flow } = ports;
  const timings = ports.timings ?? STALE_WAIT_TIMINGS;
  // The last reminder went already: the task is left for its owner.
  if ((await flow.store.get(staleWaitNotifyKey(task.taskId, revision, "final"))) !== undefined) return "final_sent";
  const check = await publishedWorkCheck(flow, task);
  if (check !== "clean") return finalInstead(ports, task, revision, nowMs, check);
  // The task is read again right before the close: a person who answered or decided meanwhile moved its workflow, and theirs is the newer word.
  const fresh = await readTask(flow, task.taskId);
  if (fresh === undefined || !isOpen(fresh, flow.companyId) || fresh.workflow?.revision !== revision || !waitsOnPerson(fresh.workflow)) return "stale";
  // PV2 (owner 2026-12-23): the confirm fact moves no revision, so the revision guard cannot see one that landed after the check above. A task OPEN only by it is never closed, and its pull request is left open.
  if (confirmedOpenOnly(fresh)) return finalInstead(ports, task, revision, nowMs, "unchecked");
  // Before the close: the close closes the pull requests, and the line below must still say whether there was a branch.
  const branch = await hasBranch(flow, fresh);
  if (!(await closedAtRevision(flow, fresh, revision))) return "stale";
  log(flow, { event: "task_flow.stale_wait_closed", taskId: task.taskId, revision });
  await tellClosed(flow, fresh, timings, nowMs, branch);
  await expireNoticeRows(flow, task.taskId, undefined, nowMs);
  return "closed";
}

/** The close, only at the revision judged and with no step started since, checked in the close's own transaction: false when a person resumed the task in between (they keep it). */
async function closedAtRevision(flow: TaskFlowDeps, task: TaskRecord, revision: number): Promise<boolean> {
  try {
    await closeLoadedTask(flow, task, STALE_WAIT_ACTOR, "system", { closePullRequests: true, onlyIdleAtRevision: revision });
    return true;
  } catch (error) {
    if (error instanceof AgentXError && error.code === "CHANGE_STALE") return false;
    throw error;
  }
}

/**
 * The notice rows of a wait that ended get an expiry, so they do not stay for ever: every row of a task that closed, and the rows of earlier workflow revisions once a later wait writes its own (`keepRevision`).
 * Best effort and bounded (at most 40 rows): a row left behind keeps its backstop expiry.
 */
async function expireNoticeRows(flow: TaskFlowDeps, taskId: string, keepRevision: number | undefined, nowMs: number): Promise<void> {
  const expiry = Math.floor(nowMs / 1000) + NOTICE_KEEP_AFTER_END_SECONDS;
  try {
    const page = await flow.store.query({ pk: staleWaitNotifyKey(taskId, 0, "closing").pk, sk: { op: "beginsWith", prefix: STALE_WAIT_NOTIFY_PREFIX }, limit: 40 });
    for (const row of page.items) {
      const revision = row["workflowRevision"], step = row["step"];
      const ended = keepRevision === undefined || (typeof revision === "number" && revision < keepRevision);
      const current = row[INDEX_EXPIRY_ATTRIBUTE];
      if (!ended || row["entityType"] !== "STALE_WAIT_NOTIFY" || typeof revision !== "number" || typeof step !== "string" || (typeof current === "number" && current <= expiry)) continue;
      // The row is named again from what it says (revision and step), never forwarded from the read.
      await flow.store.update({ key: staleWaitNotifyKey(taskId, revision, step as StaleWaitStep), ops: [change.set(INDEX_EXPIRY_ATTRIBUTE, expiry)], condition: when.present() }).catch(() => undefined);
    }
  } catch (error) {
    log(flow, { event: "task_flow.stale_wait_expiry_failed", taskId, error: error instanceof Error ? error.name : "unknown" });
  }
}

/** Whether the task published a branch (a pull request was recorded for it): only then is "its branch is kept" true. Read before the close; a read that fails says no. */
async function hasBranch(flow: TaskFlowDeps, task: TaskRecord): Promise<boolean> {
  if ((task.workflow?.pullRequests ?? []).length > 0) return true;
  return (await openRovaraPullRequests(flow, task)).length > 0;
}

/** The closed task says why: a line on its timeline. Best effort: the close stands without it. */
async function tellClosed(flow: TaskFlowDeps, task: TaskRecord, timings: StaleWaitTimings, nowMs: number, branch: boolean): Promise<void> {
  if (task.sessionId === undefined) return;
  try {
    await new SessionStore(flow.store).appendEvent(flow.companyId, task.sessionId, { eventId: sessionEventId("status", `stale-wait-closed-${task.taskId}`), at: new Date(nowMs).toISOString(), type: "status", actor: { kind: "system" }, text: staleWaitClosedWords(timings.closeAfterDays, branch) });
  } catch (error) {
    log(flow, { event: "task_flow.stale_wait_close_line_failed", taskId: task.taskId, error: error instanceof Error ? error.name : "unknown" });
  }
}

