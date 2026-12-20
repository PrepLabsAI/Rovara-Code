// A session's summary (lane L6b, inventory B6; the hosted product's Plan 5 Task 7a): what Live, Home and the header show, recomputed from the source records and never from a stream record's own contents, so a
// stale or out-of-order batch is only a reason to look again. A refresh writes the summary, the live tile and one event in one transaction, and tells the change hooks afterwards.
//
// A session ENDS only when its work is over (`endedOf`): a closed task, a merged or closed workflow, a workspace that could not be prepared. A stopped task is `stopped` and a task between turns is `waiting`;
// both stay open. An ended session never reopens. Chain runs and sessions on a Mac are the hosted product's; this lane reads task sessions only.
//
// The sources are seams (facts.ts): the task flow's facts and the cost ledger's total. The decision tree below is the hosted product's, over those facts.
import { createHash } from "node:crypto";
import {
  INDEX_EXPIRY_ATTRIBUTE, LIVE_ENDED_KEEP_HOURS, NO_CODE_CHANGED_STEP, SESSION_NEEDS_PEOPLE_MAX, SESSION_RETENTION_DAYS, SESSION_TITLE_MAX, SESSION_PEEK_MAX_CHARS, SessionSummarySchema, agentSessionKey,
  canonicalJson, change, failureCause, isNoCodeChangedReason, liveSessionKey, openAgentSessionKey, redactText, sessionEventId, sessionTaskStatus, taskStatusText, when,
  type AgentSessionRecord, type DocumentStore, type OrgId, type SessionEvent, type SessionId, type SessionStatus, type SessionSummary, type TaskStatus, type TransactItem,
} from "@agentx/contracts";
import { AgentSessionRecordSchema } from "@agentx/contracts";
import { blockedOnSpend } from "../task-view/state.js";
import { defaultTaskDisplay } from "./display.js";
import { TASK_STAMP_ABSENT, type SessionCostSource, type SessionInputGuard, type SessionTaskFacts, type TaskFactsSource } from "./facts.js";
import { SessionStore, jsonOf, sessionEventItem } from "./store.js";

type Log = (entry: Record<string, unknown>) => void;
/** The refresh's log: the caller's, or one JSON line on the console. */
const logOf = (deps: { log?: Log | undefined }): Log => deps.log ?? ((entry) => console.log(JSON.stringify({ component: "broker", ...entry })));

/** What changed in one committed refresh. */
export interface SessionChange {
  orgId: OrgId;
  sessionId: SessionId;
  /** The session as the refresh left it. */
  session: AgentSessionRecord;
  previous: SessionSummary;
  summary: SessionSummary;
  summaryRevision: number;
  statusChanged: boolean;
  stepChanged: boolean;
  /** The refresh that ended the session. */
  ended: boolean;
  at: string;
}

/** A hook told of every committed change (the notification queue is one). A hook's failure is logged and never thrown: a notice is never a reason for a refresh to fail. */
export type SessionChangeHook = (change: SessionChange) => Promise<void>;

export interface SummaryDependencies {
  store: DocumentStore;
  facts: TaskFactsSource;
  cost: SessionCostSource;
  now?: () => Date;
  log?: Log;
  onChange?: readonly SessionChangeHook[];
  /** Run after every refresh of a session that exists, whether or not its summary changed (the messages a step took are settled here). A failure is logged, never thrown. */
  afterRefresh?: (orgId: OrgId, sessionId: SessionId) => Promise<void>;
}

// ---- digest and small helpers

/** SHA-256 of the summary's canonical JSON without `computedAt` (and without the digest itself). */
export function sessionSummaryDigest(summary: Omit<SessionSummary, "digest" | "computedAt">): string {
  return createHash("sha256").update(canonicalJson(summary), "utf8").digest("hex");
}

const SECONDS_PER_DAY = 86_400;
const cleanUsd = (value: number) => Math.round(value * 1e6) / 1e6;
/** The step line of a task Rovara answered without changing code. */
export const ANSWERED_STEP = "Answered: no code change was needed";

/** A question Rovara answered (outcome ANSWERED) ended `succeeded` for older readers, but says so with its own member and step: "Answered", never "Finished" with every step "not started". */
function answeredParts(facts: SessionTaskFacts, step: string | undefined): { step: string | undefined; answered?: true } {
  return facts.workflow?.stage === "CLOSED" && facts.workflow.outcome === "ANSWERED" ? { step: ANSWERED_STEP, answered: true } : { step };
}

const seconds = (at: string) => Math.floor(Date.parse(at) / 1000);

/** One line, no control or format characters, cut to the summary's step limit. */
const stepText = (text: string): string | undefined => {
  const clean = redactText(text).replace(/[\p{Cc}\p{Cf}]+/gu, " ").replace(/\s+/gu, " ").trim();
  const cut = [...clean].slice(0, SESSION_TITLE_MAX).join("").trimEnd();
  return cut === "" ? undefined : cut;
};

const peekText = (text: string): string | undefined => {
  const cut = [...redactText(text).replace(/[\p{Cc}\p{Cf}]+/gu, " ").trim()].slice(0, SESSION_PEEK_MAX_CHARS).join("");
  return cut === "" ? undefined : cut;
};

// ---- what is computed

type Ended = { status: "succeeded" | "failed" | "cancelled"; at: string };
export interface Computed {
  summary: SessionSummary;
  /** Set when the source says the work is over. */
  ended?: Ended;
}

interface Parts {
  status: SessionStatus;
  step?: string | undefined;
  peek?: string | undefined;
  lastRunFailed?: true | undefined;
  workflowBlocked?: true | undefined;
  answered?: true | undefined;
  costUsd: number;
  runLimitUsd?: number | undefined;
  stopAtUsd?: number | undefined;
  needsPeople?: readonly string[];
  pendingApprovals?: number;
  display?: TaskStatus | undefined;
}

function assemble(parts: Parts, nowMs: number): SessionSummary {
  const needsPeople = [...new Set(parts.needsPeople ?? [])].slice(0, SESSION_NEEDS_PEOPLE_MAX);
  const base = {
    status: parts.status,
    ...(parts.step === undefined ? {} : { step: parts.step }),
    ...(parts.peek === undefined ? {} : { peek: parts.peek }),
    ...(parts.lastRunFailed === undefined ? {} : { lastRunFailed: parts.lastRunFailed }),
    ...(parts.workflowBlocked === undefined ? {} : { workflowBlocked: parts.workflowBlocked }),
    ...(parts.answered === undefined ? {} : { answered: parts.answered }),
    costUsd: cleanUsd(parts.costUsd),
    ...(parts.runLimitUsd === undefined ? {} : { runLimitUsd: parts.runLimitUsd }),
    ...(parts.stopAtUsd === undefined ? {} : { stopAtUsd: parts.stopAtUsd }),
    needsPeople,
    pendingApprovals: parts.pendingApprovals ?? 0,
    ...(parts.display === undefined ? {} : { display: parts.display }),
  };
  return { ...base, digest: sessionSummaryDigest(base), computedAt: new Date(nowMs).toISOString() };
}

/** Whether the work is over, and how. */
function endedOf(facts: SessionTaskFacts, at: string): Ended | undefined {
  const workflow = facts.workflow;
  const closedStatus: Ended["status"] = facts.runStatus === "SUCCEEDED" ? "succeeded" : facts.runStatus === "FAILED" || facts.runStatus === "INTERRUPTED" ? "failed" : "cancelled";
  // A workspace that could not be prepared never started the workflow: its step stays marked running with nothing behind it, and only a close is left. The session ends failed when the preparation does.
  if (workflow !== undefined && facts.failedPrepare !== undefined) return { status: "failed", at: facts.failedPrepare.at ?? at };
  if (workflow?.stage === "MERGED") return { status: "succeeded", at };
  // A question that needed no code change succeeded; a plan that was rejected or a task that was closed did not.
  if (workflow?.stage === "CLOSED" && workflow.outcome === "ANSWERED") return { status: "succeeded", at };
  if (workflow?.stage === "CLOSED") return { status: "cancelled", at };
  // A task the owner closed before its work was merged or answered did not finish and did not fail: it was closed, however its last step ended. A plain task keeps the end of its last run.
  if (facts.closedAt !== undefined) return { status: workflow === undefined ? closedStatus : "cancelled", at };
  return undefined;
}

/** What an open workflow's stage and state say of its session: the status (only a stage that waits on a person is not running), whether a blocked step can be retried, and the step line a no-code-change block adds. */
function workflowOpenStatus(workflow: NonNullable<SessionTaskFacts["workflow"]>, facts: SessionTaskFacts): { status: SessionStatus; workflowBlocked?: true; step?: string } {
  const blocked = workflow.state === "BLOCKED";
  // A coding run that needed no code change reads as that, not as "Coding" (the person is asked to close the task or ask for a change; nothing is running).
  const step = blocked && isNoCodeChangedReason(workflow.blockReason) ? NO_CODE_CHANGED_STEP : undefined;
  const parts = { ...(blocked ? { workflowBlocked: true as const } : {}), ...(step === undefined ? {} : { step }) };
  // Only a stage that waits on a person is not running: a plan under review needs its owner, a blocked task needs someone, a pull request waits to be merged. The checks and reviews also sit in WAITING
  // between runs, but nobody is needed for them. Understand's questions wait for a person too.
  if ((workflow.stage === "PLAN_REVIEW" && workflow.state === "WAITING") || (workflow.stage === "UNDERSTAND" && workflow.state === "WAITING") || blocked) return { status: "needs_person", ...parts };
  if (workflow.stage === "WAIT_FOR_MERGE" && workflow.state === "WAITING") return { status: "waiting", ...parts };
  // A stop that landed before the instructions ran cancels nothing and leaves the step marked running with nothing behind it; the task reads cancelled then, and so does the session.
  if (facts.runStatus === "CANCELLED" && workflow.state === "RUNNING") return { status: "stopped", ...parts };
  return { status: facts.runStatus === "STARTING" ? "starting" : "running", ...parts };
}

/**
 * The open workflow's session status as the task page says it (G1205 gap 15: the header and the body say one thing). A step blocked on spend is the standing's Stopped pill (nobody's retry lifts it), so the session reads paused,
 * never "needs a person" while the task page says Stopped.
 */
function workflowStatusNow(workflow: NonNullable<SessionTaskFacts["workflow"]>, facts: SessionTaskFacts): ReturnType<typeof workflowOpenStatus> {
  const open = workflowOpenStatus(workflow, facts);
  return workflow.state === "BLOCKED" && blockedOnSpend({ state: "BLOCKED", blockReason: workflow.blockReason }) ? { ...open, status: "paused" } : open;
}

/** What the last run says of a task with no workflow: its session status, whether it failed, and the step line a failure adds. */
function plainTaskStatus(facts: SessionTaskFacts): { status: SessionStatus; lastRunFailed?: true; step?: string } {
  switch (facts.runStatus) {
    case "STARTING": return { status: "starting" };
    case "RUNNING": return { status: "running" };
    case "CANCELLED": return { status: "stopped" };
    case "FAILED": case "INTERRUPTED": return { status: "waiting", lastRunFailed: true, step: `Stopped: ${failureCause(facts.failureCategory)}` };
    default: return { status: "waiting" };
  }
}

/** The summary of a task session from the task's facts and its cost. Pure: no store, no clock beyond `nowMs`. */
export function computeTaskState(facts: SessionTaskFacts, costUsd: number, previous: SessionSummary | undefined, nowMs: number): Computed {
  const workflow = facts.workflow;
  const at = facts.closedAt ?? facts.endedAt ?? facts.updatedAt;
  const costs = { costUsd, runLimitUsd: facts.runLimitUsd, stopAtUsd: facts.stopAtUsd };
  const step = facts.step === undefined ? undefined : stepText(facts.step);

  const ended = endedOf(facts, at);
  if (ended !== undefined) {
    return { ended, summary: assemble({ status: ended.status, ...answeredParts(facts, step), display: facts.display ?? defaultTaskDisplay(facts, ended.status, { ended: true }), ...costs }, nowMs) };
  }

  // Open: the workflow stage decides first, then the last run.
  let status: SessionStatus;
  let openStep = step;
  let lastRunFailed: true | undefined;
  let workflowBlocked: true | undefined;
  if (facts.budgetPaused === true || facts.stoppedByPerson === true) {
    // The budget pause outranks a stop. F2-B: a person's own Stop is not a wait for them (the standing's Stopped pill): the session reads stopped. Either way a blocked step can still be retried (the flag lets the session offer the button).
    status = facts.budgetPaused === true ? "paused" : "stopped";
    if (workflow?.state === "BLOCKED") workflowBlocked = true;
  } else if (workflow !== undefined) {
    const open = workflowStatusNow(workflow, facts);
    status = open.status;
    workflowBlocked = open.workflowBlocked;
    openStep = open.step ?? openStep;
  } else {
    const plain = plainTaskStatus(facts);
    status = plain.status;
    lastRunFailed = plain.lastRunFailed;
    openStep = plain.step ?? openStep;
  }
  const needsPeople = [...(facts.waitingOn ?? [])];
  // The person the task waits on is its owner; a task that waits on a decision with nobody named waits on the owner.
  if (status === "needs_person" && needsPeople.length === 0) needsPeople.push(facts.ownerDeveloperId);
  if ((workflow?.stage === "PLAN_REVIEW" || workflow?.stage === "UNDERSTAND") && workflow.state === "WAITING" && !needsPeople.includes(facts.ownerDeveloperId)) needsPeople.push(facts.ownerDeveloperId);
  // A run whose events can't be read keeps the peek the summary had: a missing line is not a reason to blank it.
  const peek = facts.peek === undefined ? previous?.peek : peekText(facts.peek);
  const display = facts.display ?? defaultTaskDisplay(facts, status, { lastRunFailed, step: openStep });
  return { summary: assemble({ status, step: openStep, peek, lastRunFailed, workflowBlocked, needsPeople, pendingApprovals: facts.pendingApprovals ?? 0, display, ...costs }, nowMs) };
}

/** The summary of a session from its source records, and the stamp of the task's own record the facts were read from (`undefined`: the source keeps none, or the session is not a task's). */
async function computeWithStamp(deps: SummaryDependencies, session: AgentSessionRecord): Promise<{ state: Computed | undefined; stamp: string | undefined; guards?: readonly SessionInputGuard[] | undefined }> {
  if (session.subject.kind !== "task") return { state: undefined, stamp: undefined };
  const facts = await deps.facts.read(session.orgId, session.subject.taskId);
  // A task of another company is not this session's task.
  if (facts === undefined || facts.companyId !== session.orgId || facts.taskId !== session.subject.taskId) return { state: undefined, stamp: deps.facts.stamps === undefined ? undefined : TASK_STAMP_ABSENT };
  const costUsd = await deps.cost.costUsd(session.orgId, facts.taskId);
  return { state: computeTaskState(facts, costUsd, session.summary, (deps.now ?? (() => new Date()))().getTime()), stamp: facts.stamp, guards: facts.inputGuards };
}


// ---- the refresh

/** What an ended session with no status-model words says on its timeline. */
const ENDED_WORDS: Partial<Record<SessionStatus, string>> = { succeeded: "Finished", failed: "Stopped: the run stopped with an error", cancelled: "Closed" };

function changeEvent(session: AgentSessionRecord, next: SessionSummary, revision: number, statusChanged: boolean, stepChanged: boolean, ending: boolean): SessionEvent | undefined {
  if (!statusChanged && !stepChanged) return undefined;
  const type = stepChanged && !ending && next.step !== undefined ? "step" as const : "status" as const;
  // The one status model's words; a summary written before it reads its plain status the same way.
  const said = next.display === undefined && ENDED_WORDS[next.status] !== undefined ? ENDED_WORDS[next.status]! : taskStatusText(sessionTaskStatus(next));
  const text = type === "step" ? `${statusChanged ? `${said}. ` : ""}Step: ${next.step ?? ""}` : said;
  return { eventId: sessionEventId(type, `${session.sessionId}:${String(revision)}`), at: next.computedAt, type, actor: { kind: "system" }, text };
}

function tileOf(session: AgentSessionRecord, summary: SessionSummary, revision: number, endedAt: string | undefined): Record<string, unknown> {
  return {
    ...liveSessionKey(session.orgId, session.sessionId), entityType: "LIVE_SESSION", orgId: session.orgId, sessionId: session.sessionId, kind: session.kind,
    ...(session.project === undefined ? {} : { project: session.project }), ownerId: session.owner.developerId, owner: session.owner, title: session.title,
    ...(session.agent === undefined ? {} : { agent: session.agent }), where: session.where, status: summary.status, summary, summaryRevision: revision, revision: session.revision,
    createdAt: session.createdAt, updatedAt: summary.computedAt,
    ...(endedAt === undefined ? {} : { endedAt, [INDEX_EXPIRY_ATTRIBUTE]: seconds(endedAt) + LIVE_ENDED_KEEP_HOURS * 3600 }),
  };
}

/**
 * Recomputes one session's summary and, when its digest differs, writes it: META `summary` and `summaryRevision + 1` (conditional on the revision read; one re-read on a lost race), the live tile, and a
 * `status` or `step` event when either changed (its id comes from the new revision, so it is told once). The first ended summary also sets `endedAt`, takes the session out of the sweep's list and sets
 * its retention. An ended session never reopens, and keeps the status it ended with while its cost catches up.
 */
export async function refreshSessionSummary(deps: SummaryDependencies, orgId: OrgId, sessionId: SessionId, options: RefreshOptions = {}): Promise<"unchanged" | "updated"> {
  // Review SW-2296: when this refresh began to read (before its first read of the task and its standings): a standing written after it is newer than what this refresh saw (`inputsAt`, the sweep's `mergeAt` check).
  const readAt = (deps.now ?? (() => new Date()))().toISOString();
  const { result, source } = await refreshSessionSummaryOnce(deps, orgId, sessionId);
  let afterDone = true;
  if (deps.afterRefresh !== undefined) {
    try { await deps.afterRefresh(orgId, sessionId); } catch (error) {
      afterDone = false;
      logOf(deps)({ event: "agent_session.after_refresh_failed", sessionId, error: error instanceof Error ? error.name : "unknown" });
    }
  }
  // Only the sweep and the change-triggered refresh (`session-refresh`, the same hooks) keep the stamp, and only when every step of this refresh finished: a refresh that did not is looked at again at the next pass, never skipped.
  if (options.recordStamp === true && afterDone && source !== undefined) await recordSourceStamp(deps, orgId, sessionId, source, options.markActive === true || result === "updated", readAt);
  return result;
}

/** What a refresh read the session's task at: the task and the stamp of its record, taken before the facts. */
interface RefreshSource { taskId: string; stamp: string }
interface RefreshOutcome { result: "unchanged" | "updated"; source?: RefreshSource }
const outcome = (result: RefreshOutcome["result"], source: RefreshSource | undefined): RefreshOutcome => (source === undefined ? { result } : { result, source });
/** What the refresh keeps for the sweep: only a task's session, and only when the fact source gave a stamp. */
const sourceOf = (session: AgentSessionRecord, stamp: string | undefined): RefreshSource | undefined => (stamp !== undefined && session.subject.kind === "task" ? { taskId: session.subject.taskId, stamp } : undefined);
export interface RefreshOptions {
  /** The sweep asks for this: keep the stamp of the task's record (and the time of this full refresh) on the session's open-list row, so the next passes can skip the session while the task is as it was. */
  recordStamp?: boolean;
  /** The refresh was made because the session's task changed (a change of its record or tracking item, or a stamp that moved): the session is active, so its open-list row's `activeAt` is moved to now and the sweep looks at it at the active pace (`SESSION_IDLE_TIERS`). A refresh that wrote a new summary is active too. */
  markActive?: boolean;
}

/**
 * Writes the stamp, the task and the time of a full refresh on the session's open-list row (the row the sweep already reads, so a pass learns a session's state at no extra read). Only while the row is there (an ended session has none).
 * A write that fails is logged and never thrown: the session then has no current stamp and the next pass refreshes it in full, which is the same as before the stamp existed.
 */
async function recordSourceStamp(deps: SummaryDependencies, orgId: OrgId, sessionId: SessionId, source: RefreshSource, active: boolean, readAt: string): Promise<void> {
  const at = (deps.now ?? (() => new Date()))().toISOString();
  try {
    await deps.store.update({
      key: openAgentSessionKey(orgId, sessionId),
      ops: [change.set("taskId", source.taskId), change.set("stamp", source.stamp), change.set("fullAt", at), change.set("inputsAt", readAt), active ? change.set("activeAt", at) : change.setIfAbsent("activeAt", at)],
      condition: when.and(when.present(), when.eq("orgId", orgId)),
    });
  } catch (error) {
    logOf(deps)({ event: "agent_session.stamp_write_failed", error: error instanceof Error ? error.name : "unknown" });
  }
}

/** What the committed change hands to the hooks. */
interface CommittedChange { orgId: OrgId; sessionId: SessionId; session: AgentSessionRecord; summary: SessionSummary; revision: number; endedAt: string | undefined; statusChanged: boolean; stepChanged: boolean; ending: boolean }

/** After a committed write: builds the session record the hooks get (a record that can't be built is logged, never thrown, and no hook runs) and runs each hook, a failing hook logged and skipped. */
async function notifyCommitted(deps: SummaryDependencies, c: CommittedChange): Promise<void> {
  const log: Log = logOf(deps);
  const { orgId, sessionId, session, summary, revision, endedAt } = c;
  let written: AgentSessionRecord;
  try {
    written = AgentSessionRecordSchema.parse({ ...session, summary, summaryRevision: revision, updatedAt: summary.computedAt, ...(endedAt === undefined ? {} : { endedAt }) });
  } catch (error) {
    log({ event: "agent_session.notice_record_invalid", orgId, sessionId, error: error instanceof Error ? error.name : "unknown" });
    return;
  }
  const committed: SessionChange = { orgId, sessionId, session: written, previous: session.summary, summary, summaryRevision: revision, statusChanged: c.statusChanged, stepChanged: c.stepChanged, ended: c.ending, at: summary.computedAt };
  for (const hook of deps.onChange ?? []) {
    try { await hook(committed); } catch (error) { log({ event: "agent_session.notice_hook_failed", sessionId, error: error instanceof Error ? error.name : "unknown" }); }
  }
}

async function refreshSessionSummaryOnce(deps: SummaryDependencies, orgId: OrgId, sessionId: SessionId): Promise<RefreshOutcome> {
  const sessions = new SessionStore(deps.store);
  const log: Log = logOf(deps);
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const session = await sessions.get(orgId, sessionId);
    if (session === undefined) return { result: "unchanged" };
    const { state, stamp, guards } = await computeWithStamp(deps, session);
    // What this read of the task was taken at: kept only when the refresh finishes (a session whose refresh did not is never skipped), and only for a task's session.
    const source = sourceOf(session, stamp);
    if (state === undefined) return outcome("unchanged", source);
    const wasEnded = session.endedAt !== undefined;
    if (wasEnded && state.ended === undefined) {
      log({ event: "agent_session.reopen_refused", orgId, sessionId });
      return outcome("unchanged", source);
    }
    // An ended session keeps the status it ended with.
    const summary = wasEnded && state.summary.status !== session.summary.status
      ? assemble({ ...state.summary, status: session.summary.status }, Date.parse(state.summary.computedAt))
      : state.summary;
    if (summary.digest === session.summary.digest) return outcome("unchanged", source);
    // What is written must be a summary the schema accepts: a committed one that fails it would make the session unreadable and no refresh could fix it.
    const valid = SessionSummarySchema.safeParse(summary);
    if (!valid.success) {
      log({ event: "agent_session.summary_invalid", orgId, sessionId, problem: valid.error.issues[0]?.path.join(".") ?? "summary" });
      // The same record gives the same summary: the age limit looks again, not every pass.
      return outcome("unchanged", source);
    }

    const revision = session.summaryRevision + 1;
    const ending = !wasEnded && state.ended !== undefined;
    const endedAt = wasEnded ? session.endedAt : state.ended?.at;
    const statusChanged = summary.status !== session.summary.status;
    const stepChanged = (summary.step ?? "") !== (session.summary.step ?? "");
    const event = changeEvent(session, summary, revision, statusChanged, stepChanged, ending);
    const items: TransactItem[] = [
      {
        kind: "update", key: agentSessionKey(orgId, sessionId, "META"),
        ops: [
          change.set("summary", jsonOf(summary)), change.set("summaryRevision", revision), change.set("updatedAt", summary.computedAt),
          ...(ending ? [change.set("endedAt", endedAt!), change.set(INDEX_EXPIRY_ATTRIBUTE, seconds(endedAt!) + SESSION_RETENTION_DAYS * SECONDS_PER_DAY)] : []),
        ],
        // Also on the session's own revision: the tile written below carries the header this read saw, so a change of the header in between sends the refresh back to read again.
        condition: when.and(when.present(), when.eq("orgId", orgId), when.eq("summaryRevision", session.summaryRevision), when.eq("revision", session.revision)),
      },
      { kind: "put", item: jsonOf(tileOf(session, summary, revision, endedAt)) },
      ...(event === undefined ? [] : [sessionEventItem({ orgId, sessionId }, event)]),
      ...(ending ? [{ kind: "delete" as const, key: openAgentSessionKey(orgId, sessionId) }] : []),
      // Review SW-2296: every record the merge words were computed from is still at the version read (a standing demoted since fails this write, and the refresh reads again).
      ...(guards ?? []).map((guard): TransactItem => ({ kind: "check", key: guard.key, condition: guard.version === undefined ? when.notExists("version") : when.eq("version", guard.version) })),
    ];
    const result = await deps.store.transact(items);
    // Another refresh got there first (or the event is already told): look again, once.
    if (!result.applied) continue;
    // The change is committed: a record that can't be built for the hooks is logged, never thrown.
    await notifyCommitted(deps, { orgId, sessionId, session, summary, revision, endedAt, statusChanged, stepChanged, ending });
    return outcome("updated", source);
  }
  // Both reads lost their race: nothing was written, so no stamp is kept and the next pass refreshes the session again.
  return { result: "unchanged" };
}
