// F2-A: the facts `stateOf` reads, gathered for one task from what the core already holds: the task record (its workflow, its plan self-check), the merge tracking in the store, and the registry's state-only offers (whether a
// decision waits). Merge tracking is read from the STORE, never from the task view's optional `mergeTracking` member (the view serves it only on v2 full reads). A host adds the few facts the record does not hold (a prepare that
// failed, the budget pause, a wait on the system, the review round it serves) through `extra`.
import { queuePlaceOf } from "../task-flow/task-queue-read.js";
import { linePlaceOf } from "../machine-queue/queue.js";
import { companySlotsKey, neverGotMachine } from "../machine-queue/ledger.js";
import { memoizedRead } from "../request-read-memo.js";
import { DECISION_MOVES, MERGE_HOST_HOLD_KINDS, OWNER_LEFT_PROJECT_WORDS, WORKFLOW_BLOCK_REASONS, openReviewFindings, workflowCheckResultCleared, type DocumentStore, type MergeHostHold, type MergeTrackingItem, type OrgId, type WorkflowSnapshot } from "@agentx/contracts";
import { planRevisionsUsed } from "../../developer/plan-self-check.js";
import { NO_CI_GRACE_MS, noCiSettled, readyToMerge } from "../merge/merge-tracking.js";
import { ownChecksOf } from "../merge/merge.js";
import { growthOwedOf, owedLevelOf, type GrowthOwed } from "../merge/grown-owed.js";
import { readMergeTracking } from "../merge/store.js";
import { personMergeView, readTaskStandings } from "../merge/merge-standing.js";
import { dispatchRowKey } from "../task-flow/keys.js";
import { personWaitOf } from "../task-flow/waits-on-person.js";
import { STOPPED_CHECKS_REASON, STOPPED_STEP_REASON } from "../task-flow/cancel.js";
import { planDocumentKindOf } from "../plan/answer.js";
import { stateOffers } from "../task-actions/index.js";
import type { TaskFlowDeps } from "../task-flow/deps.js";
import { workspaceOperations } from "../task-flow/reads.js";
import type { TaskRecord } from "../task-flow/records.js";
import { readWorkspace } from "../task-flow/stage-machine.js";
import type { StandingFacts, SystemWait } from "./state.js";
import type { MergeStandingWords } from "./status.js";

/** A step refused because nobody who owns the task still has its project waits on a project admin, not on an owner who is not there (`needs_role`: "Needs a project admin"). */
function projectAdminAsk(workflow: WorkflowSnapshot | undefined): { askedRole?: "project_admin" } {
  return workflow?.state === "BLOCKED" && workflow.blockReason === OWNER_LEFT_PROJECT_WORDS ? { askedRole: "project_admin" } : {};
}

/** What a host knows that the stored task does not say. Everything the stored task and its workspace do say (a prepare that failed, a person's Stop, the review round of a custom sequence) is read by `standingFactsOf` itself, so every surface sees it. */
export interface ExtraFacts {
  failedPrepare?: boolean | undefined;
  budgetPaused?: boolean | undefined;
  stoppedByPerson?: boolean | undefined;
  runLost?: boolean | undefined;
  wait?: SystemWait | undefined;
  reviewRound?: { round: number; max: number } | undefined;
}

/** Whether a decision waits on a person: the stored task offers a decision move (the registry's own `when`, no person asked), or its step is blocked for a reason a person may lift, or the plan or the questions wait. */
export async function needsPersonOf(task: TaskRecord): Promise<boolean> {
  const workflow = task.workflow;
  if (task.closedAt !== undefined || workflow === undefined) return false;
  if ((workflow.stage === "PLAN_REVIEW" || workflow.stage === "UNDERSTAND") && workflow.state === "WAITING") return true;
  // A move offered while the engine itself is doing the next thing is not a decision waiting: a change ready to publish offers "Send back to coding" for the seconds before the engine opens its pull request (PULL_REQUEST, READY), and the
  // task read "Needs you: A decision is waiting" there, in Slack and Linear, before any pull request existed (beta 2026-12-14). Only a state that waits on a person (`personWaitOf`, the one list the parking and the place holders read) is a decision.
  if (personWaitOf(workflow) === undefined) return false;
  const offers = await stateOffers({ plan: true, merge: false, people: false }, task);
  return offers.some((offer) => DECISION_MOVES.includes(offer.id));
}

/** Why a blocked review needs a person: it found problems (open blocking findings of the current code), or it could not finish (a review that is unreadable, timed out or missing), or it could not even start (the dispatch failed for good: the fixed reason). Absent at any other step. */
export function reviewBlockOf(workflow: WorkflowSnapshot | undefined): "findings" | "unfinished" | "not_started" | undefined {
  if (workflow === undefined || workflow.stage !== "REVIEW" || workflow.state !== "BLOCKED") return undefined;
  if (workflow.blockReason === WORKFLOW_BLOCK_REASONS.reviewsCouldNotStart) return "not_started";
  return openReviewFindings(workflow).length > 0 ? "findings" : "unfinished";
}

/**
 * A step whose start failed and whose dispatch the sweep is still retrying (its row has failed at least once and the step is not blocked yet): the task is waiting, not stuck. Only after the last attempt does it block (and read Needs you,
 * `WORKFLOW_BLOCK_REASONS.reviewsCouldNotStart`). Undefined when no start is being retried.
 */
async function startRowOf(deps: Pick<TaskFlowDeps, "store" | "companyId">, task: TaskRecord): Promise<{ retry?: SystemWait; due: boolean }> {
  const workflow = task.workflow;
  if (workflow === undefined || task.closedAt !== undefined || workflow.state === "BLOCKED" || workflow.state === "COMPLETE") return { due: false };
  const row = await deps.store.get(dispatchRowKey(deps.companyId, task.taskId, workflow.revision)).catch(() => undefined);
  // A row still standing is a step that is due and has not started (the dispatch resolves it when the step starts): the task page shows "machine starting" until one has.
  if (row === undefined) return { due: false };
  if (typeof row["attempts"] !== "number" || row["attempts"] < 1) return { due: true };
  return { due: true, retry: row["kind"] === "REVIEW" ? "start_reviews" : "start_step" };
}

/** The wait a task shows: what the host passed, else its run's place in the machine line (no worker machine was free: `no_machine`, with the place), else a step whose start is being tried again. Any fault reading the line reads as not in line: the view never fails for it. */
async function waitFactsOf(deps: Pick<TaskFlowDeps, "store" | "companyId">, task: TaskRecord, passed: SystemWait | undefined, retry: SystemWait | undefined): Promise<{ wait?: SystemWait; machineLine?: { position: number } }> {
  if (passed !== undefined) return { wait: passed };
  const position = await machineLinePositionOf(deps, task);
  if (position !== undefined) return { wait: "no_machine", machineLine: { position } };
  return retry === undefined ? {} : { wait: retry };
}

async function machineLinePositionOf(deps: Pick<TaskFlowDeps, "store" | "companyId">, task: TaskRecord): Promise<number | undefined> {
  if (task.closedAt !== undefined || task.workspaceId === undefined) return undefined;
  try {
    // The company's own count of runs in line, read once for a request (a list): with none in line, no row's place is read. A row that is not there is never kept by the table's read memo, so it is kept here.
    const waiting = await memoizedRead(`machine-line-waiting:${deps.companyId}`, async () => (await deps.store.get(companySlotsKey(deps.companyId)))?.["waiting"]);
    if (typeof waiting !== "number" || waiting <= 0) return undefined;
    const operationId = (await readWorkspace(deps, task.workspaceId))?.activeOperationId;
    if (typeof operationId !== "string") return undefined;
    // Only a run not yet handed on (ACCEPTED) can be in line.
    const operation = (await workspaceOperations(deps, task.workspaceId)).find((entry) => entry.id === operationId);
    if (operation?.status !== "ACCEPTED") return undefined;
    return (await memoizedRead(`machine-line-place:${deps.companyId}:${operationId}`, () => linePlaceOf(deps, operationId)))?.position;
  } catch {
    return undefined;
  }
}

/** The fact a standing carries when a step is due and has not started. */
const stepDueFact = (row: { due: boolean }): { stepDue?: true } => (row.due ? { stepDue: true } : {});

/** What merge tracking says of the task's pull requests, for the three facts that read it. Empty when the task has none. */
async function trackedOf(store: Pick<DocumentStore, "query">, orgId: OrgId, task: TaskRecord) {
  const workflow = task.workflow;
  if (workflow?.pullRequests === undefined || workflow.pullRequests.length === 0) return [];
  return readMergeTracking(store, task.taskId, orgId);
}

/** The merge tracking of one task, read AT MOST ONCE however many of its facts ask (the failing checks, whether the pull requests are ready, what a grown change owes): the first ask reads it, the others share that read. A read that failed is shared too (every fact then fails as it did when each read it itself). */
export type TrackedReader = () => ReturnType<typeof trackedOf>;
export const trackedOnce = (store: Pick<DocumentStore, "query">, orgId: OrgId, task: TaskRecord): TrackedReader => {
  let kept: ReturnType<typeof trackedOf> | undefined;
  return () => (kept ??= trackedOf(store, orgId, task));
};

/**
 * Whether a check failed: an open pull request whose checks fail (merge tracking, from the store), or a result recorded for the code the task holds now that failed because of the change. A check that could not run, or that
 * already failed before the change, is not "checks are failing" (`workflowCheckResultCleared`: the proof counts it, and a person weighs it at the merge).
 */
export async function failedChecksOf(store: Pick<DocumentStore, "query">, orgId: OrgId, task: TaskRecord, tracked: TrackedReader = () => trackedOf(store, orgId, task)): Promise<boolean> {
  const workflow = task.workflow;
  if (workflow === undefined) return false;
  const verification = workflow.verification;
  if (verification !== undefined && workflow.candidate !== undefined && verification.candidateDigest === workflow.candidate.digest && verification.results.some((result) => result.status === "FAILED" && !workflowCheckResultCleared(result))) return true;
  return (await tracked()).some((item) => item.state === "open" && (item.ci === "failing" || item.failingChecks.length > 0));
}

/**
 * JOURNEY-CODE (J4): whether failed checks at the merge wait have nothing working on them. The CI fix (`decideCiFix`) acts only where a failing check is NAMED on a head Rovara pushed and the rounds are not used up; when the rounds are used up the step
 * blocks and is a stop. Everything else leaves the task waiting with no step coming, which the page used to read as "working" for ever: CI that fails without naming a check, a branch someone else pushed to, and Rovara's own failed result on the
 * code that was published. True only while the task waits at the merge (WAITING) with a failure and none of the open pull requests is one the CI fix will take.
 */
export async function checksUnattendedOf(store: Pick<DocumentStore, "query">, orgId: OrgId, task: TaskRecord, failedChecks: boolean, tracked: TrackedReader = () => trackedOf(store, orgId, task)): Promise<boolean> {
  const workflow = task.workflow;
  if (!failedChecks || workflow === undefined || workflow.stage !== "WAIT_FOR_MERGE" || workflow.state !== "WAITING" || task.closedAt !== undefined) return false;
  return !(await tracked()).some((item) => item.state === "open" && item.ci === "failing" && item.failingChecks.length > 0 && item.headByRovara);
}

/**
 * Whether the pull requests that wait are mergeable on the code host, by the one PR-level reading (`readyToMerge`: open, not a draft, CI passing, reviews as asked, no conflict, Rovara's head): every pull request is tracked and
 * mergeable, and the task waits (WAITING). Undefined where there is no pull request to read. This is an INPUT of the stored merge standing (`createStandingFactsSource`), never "Ready to merge" itself: the proof and the code host's
 * own hold are not in it, so the status reads the stored standing after it (`mergeStandingOf`).
 */
export async function pullRequestMergeableOf(store: Pick<DocumentStore, "query">, orgId: OrgId, task: TaskRecord, tracked: TrackedReader = () => trackedOf(store, orgId, task)): Promise<boolean | undefined> {
  const workflow = task.workflow;
  if (workflow === undefined || workflow.stage !== "WAIT_FOR_MERGE" || workflow.pullRequests === undefined || workflow.pullRequests.length === 0) return undefined;
  const items = await tracked();
  return workflow.state === "WAITING" && items.length > 0 && items.length === workflow.pullRequests.length && items.every((item) => readyToMerge(item, ownChecksOf(workflow, item)));
}

/**
 * Batch RV: the STORED merge standing of the task's pull requests (`personMergeView` over `readTaskStandings`: the card's, the notice's and the "Rovara" Check's one projection), read only once they read mergeable, so it is layered
 * AFTER the standing's own input (`pullRequestMergeableOf`) and never computed here. A read that fails, or no standing stored for every open pull request, is "checking" (never Ready).
 */
export async function mergeStandingOf(store: Pick<DocumentStore, "query">, orgId: OrgId, task: TaskRecord, mergeable: boolean | undefined, nowMs: number, tracked: TrackedReader = () => trackedOf(store, orgId, task)): Promise<{ mergeStanding?: MergeStandingWords }> {
  if (mergeable !== true) return {};
  const view = personMergeView(await tracked().then((items) => readTaskStandings(store, orgId, task.taskId, items)).catch(() => undefined), { pullRequests: task.workflow?.pullRequests, nowMs });
  return { mergeStanding: { kind: view.kind, ask: view.ask.ask, headline: view.ask.headline } };
}

/** The `noCi` fact: the pull requests that wait sit in a repository with no CI at all, or nothing ran on them (`noCiSettled`), so the view says so and never "Waiting on CI". Empty where nothing waits or no pull request is read. */
export async function noCiOf(store: Pick<DocumentStore, "query">, orgId: OrgId, task: TaskRecord, tracked: TrackedReader = () => trackedOf(store, orgId, task)): Promise<{ noCi?: true; noCiRan?: true }> {
  const workflow = task.workflow;
  if (workflow === undefined || workflow.stage !== "WAIT_FOR_MERGE" || workflow.pullRequests === undefined || workflow.pullRequests.length === 0) return {};
  const items = await tracked();
  // `noCiRan`: a pull request among them has workflow files and nothing ran on it (`ciNoneReason`), so "no CI in this repo" would be untrue; "no CI ran" is true of all of them.
  return items.length > 0 && items.every(noCiSettled) ? { noCi: true, ...(items.some((item) => item.ciNoneReason === "nothing_ran") ? { noCiRan: true as const } : {}) } : {};
}

/**
 * Whether Merge treats the task as having no CI for its proof (owner 2026-12-12: a check of Rovara's own that gave no verdict, tied to no requirement, asks the person's tick): ANY pull request that waits sits in a repository with no CI at all
 * (`noCiSettled`). Wider than `noCi` on purpose: a task across a repository with CI and one without has only Rovara's checks for the second, so the tick is asked. The task page and every merge door read this one fact.
 */
export async function mergeNoCiOf(store: Pick<DocumentStore, "query">, orgId: OrgId, task: TaskRecord, tracked: TrackedReader = () => trackedOf(store, orgId, task)): Promise<{ noCi?: true }> {
  const workflow = task.workflow;
  if (workflow === undefined || workflow.stage !== "WAIT_FOR_MERGE" || workflow.pullRequests === undefined || workflow.pullRequests.length === 0) return {};
  return (await tracked()).some((item) => item.state !== "merged" && noCiSettled(item)) ? { noCi: true } : {};
}

/**
 * What the code host's OWN merge rules hold of the pull requests that wait to be merged (the tracking items' `hostHold`, kept per head and rewritten when a webhook wakes the pass: no read of the host here), with the held pull request's address.
 * Worst first when several are held (a required review, then required checks, then a rule that is not named, then a state the host has not said). Undefined where nothing is held, nothing waits, or no row has been read since the field existed (a row
 * written before says nothing: today's behaviour, never a hold). `unknown` is a hold: a host that has not said is never read as ready.
 */
export async function mergeHostHoldOf(store: Pick<DocumentStore, "query">, orgId: OrgId, task: TaskRecord, tracked: TrackedReader = () => trackedOf(store, orgId, task)): Promise<{ hostHold: MergeHostHold; pullRequestUrl?: string } | undefined> {
  const workflow = task.workflow;
  if (workflow === undefined || workflow.stage !== "WAIT_FOR_MERGE" || workflow.pullRequests === undefined || workflow.pullRequests.length === 0) return undefined;
  const held: Array<{ hostHold: MergeHostHold; item: MergeTrackingItem }> = [];
  for (const item of await tracked()) {
    if (item.state !== "open" || item.hostHold === undefined || item.hostHold === "clear") continue;
    held.push({ hostHold: item.hostHold, item });
  }
  const first = MERGE_HOST_HOLD_KINDS.map((kind) => held.find((entry) => entry.hostHold === kind)).find((entry) => entry !== undefined);
  if (first === undefined) return undefined;
  const url = workflow.pullRequests.find((pullRequest) => pullRequest.repositoryId === first.item.repositoryId && pullRequest.number === first.item.number)?.url;
  return { hostHold: first.hostHold, ...(url === undefined ? {} : { pullRequestUrl: url }) };
}

/**
 * The `ciSettling` fact: Rovara has not yet settled whether the pull requests that wait have CI to wait for, so the view says it is checking, never "Waiting on CI". That is so (1) before merge tracking has read every pull request once
 * (nothing is known of them, and the page used to read that as "Waiting on CI" for the minutes until the first read), and (2) while no check has ever reported and the wait `readCi` gives a head is not over, or is over but the row has not
 * been read since (the sweep reads a row every few minutes, so the stored `pending` is older than the clock: the view used to flip to "Waiting on CI" at the wait's end and stay there until the next read said "no CI"). After a read that
 * came after the wait, a head still `pending` with nothing reported has CI that is slow to start (its workflow files are there), so it says "Waiting on CI". A repository whose base requires checks has CI by definition and a required check that
 * has not reported has its own words (`required_missing`).
 */
export async function ciSettlingOf(store: Pick<DocumentStore, "query">, orgId: OrgId, task: TaskRecord, tracked: TrackedReader = () => trackedOf(store, orgId, task), nowMs: number = Date.now()): Promise<{ ciSettling?: true }> {
  const workflow = task.workflow;
  if (workflow === undefined || workflow.stage !== "WAIT_FOR_MERGE" || workflow.pullRequests === undefined || workflow.pullRequests.length === 0) return {};
  const items = await tracked();
  if (items.length < workflow.pullRequests.length) return { ciSettling: true };
  return items.every((item) => noCheckReportedYet(item) && stillSettling(item, nowMs)) ? { ciSettling: true } : {};
}

/** Nothing has reported on the pull request and nothing names a check to wait for: no required or marked check, and the checks were readable. */
const noCheckReportedYet = (item: MergeTrackingItem): boolean =>
  item.ci === "pending" && !item.checksEverSeen && item.ciBasis === "all_checks" && (item.ciMissingChecks ?? []).length === 0 && (item.ciMarked ?? []).length === 0 && item.ciUnreadableSince === undefined;

/**
 * Whether Rovara is still settling "is there CI here" for this pull request: inside the wait `readCi` gives a head before it reads "no CI" (`NO_CI_GRACE_MS` from Rovara's push, or from the first time a person's head was seen: `ciClockOf`), or
 * past it with the row not read since (its answer is not in yet). A row read after the wait that is still `pending` with nothing reported is CI that is slow to start, so it says "Waiting on CI" again, never "checking" for ever.
 */
function stillSettling(item: MergeTrackingItem, nowMs: number): boolean {
  const start = item.headByRovara !== false && item.lastRovaraPushAt !== undefined ? Date.parse(item.lastRovaraPushAt) : item.ciMissingSince === undefined ? Number.NaN : Date.parse(item.ciMissingSince);
  if (!Number.isFinite(start)) return false;
  const waitEnds = start + NO_CI_GRACE_MS;
  return waitEnds > nowMs || Date.parse(item.observedAt) < waitEnds;
}

/** What a change that grew still owes before it can merge (TIER-GROWTH-MERGE): the one reader the merge view, the press and the sessions read too. Undefined where nothing is owed or nothing waits. */
export async function growthOwedFor(store: Pick<DocumentStore, "query">, orgId: OrgId, task: TaskRecord, tracked: TrackedReader = () => trackedOf(store, orgId, task)): Promise<GrowthOwed | undefined> {
  const workflow = task.workflow;
  if (workflow === undefined || workflow.stage !== "WAIT_FOR_MERGE" || task.closedAt !== undefined || owedLevelOf(workflow) === undefined) return undefined;
  return growthOwedOf(workflow, await tracked());
}

/** The review round whose problems are being fixed, from the custom sequence's own count: a review step that sent findings back (`programRounds`) and the coding that follows it, until its re-review. Absent for the built-in path (it has no counted rounds). */
export function reviewRoundOf(workflow: WorkflowSnapshot | undefined): { round: number; max: number } | undefined {
  const program = workflow?.program;
  if (workflow === undefined || program === undefined || workflow.programRounds === undefined || (workflow.stage !== "IMPLEMENT" && workflow.stage !== "VERIFY")) return undefined;
  const at = program.steps.findIndex((step) => step.id === workflow.programStepId);
  if (at < 0) return undefined;
  for (const [index, step] of program.steps.entries()) {
    const rounds = workflow.programRounds[step.id];
    const back = step.onFindings === undefined ? -1 : program.steps.findIndex((candidate) => candidate.id === step.onFindings?.backTo);
    if (step.kind === "review" && step.onFindings !== undefined && rounds !== undefined && back >= 0 && back <= at && at < index) return { round: rounds, max: step.onFindings.maxRounds };
  }
  return undefined;
}

/**
 * Whether the workspace could not be prepared (the repository would not clone): the task's own status reads Failed there (`deriveTaskStatus`), and the standing says Stopped. A preparation a person's Stop ended is that Stop, not a failure (`standingFactsOf`).
 * `noMachine`: the last preparation never got a machine in time (it waited its whole time in the line, or the dispatch gave up), so the repository is not what failed.
 */
async function failedPrepareOf(deps: Pick<TaskFlowDeps, "store" | "companyId">, task: TaskRecord): Promise<{ noMachine: boolean; limit?: string } | undefined> {
  if (task.closedAt !== undefined) return undefined;
  if ((await readWorkspace(deps, task.workspaceId).catch(() => undefined))?.status !== "PREPARATION_FAILED") return undefined;
  const operations = await workspaceOperations(deps, task.workspaceId).catch(() => []);
  const last = operations.filter((operation) => operation.kind === "prepare").sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0))[0];
  return { noMachine: neverGotMachine(last?.error), ...(last?.stopLimit === undefined ? {} : { limit: last.stopLimit }) };
}

/**
 * Whether a person stopped the task and nothing has started the work again. The mark is on the task row (`personStop`, written with the stop's claim). A workflow task holds it while the stop's own effect is the latest move: the step it
 * blocked (one or two revisions on) or, when nothing was in flight, the step still running at the revision it stopped at. A retry or any later move leaves it behind. A task with no workflow holds it while no run began after the stop.
 */
async function stoppedByPersonOf(deps: Pick<TaskFlowDeps, "store" | "companyId">, task: TaskRecord): Promise<boolean> {
  const mark = task.personStop;
  if (mark === undefined || task.closedAt !== undefined) return false;
  const workflow = task.workflow;
  if (workflow !== undefined) {
    if (mark.revision === undefined) return false;
    // A block counts only when it IS the stop's own (its fixed sentences): a stop with nothing running and a later failed retry, or a stop that lost a race with the step's own end, are not the person's Stop.
    if (workflow.state === "BLOCKED") return (workflow.blockReason === STOPPED_STEP_REASON || workflow.blockReason === STOPPED_CHECKS_REASON) && workflow.revision > mark.revision && workflow.revision <= mark.revision + 2;
    return workflow.state === "RUNNING" && workflow.revision === mark.revision;
  }
  const operations = await workspaceOperations(deps, task.workspaceId).catch(() => undefined);
  return operations !== undefined && !operations.some((operation) => operation.createdAt > mark.at);
}

/** What a failed preparation adds to the standing: it never got a machine, or a spending limit refused it. */
const preparedFactsOf = (preparing: { noMachine: boolean; limit?: string } | undefined): Pick<StandingFacts, "noMachine" | "prepareLimit"> => ({ ...(preparing?.noMachine === true ? { noMachine: true } : {}), ...(preparing?.limit === undefined ? {} : { prepareLimit: preparing.limit }) });

/** The facts of a task that waits in its person's queue: it holds nothing and has done nothing, so only its place in line is read. */
async function queuedFactsOf(deps: Pick<TaskFlowDeps, "store" | "companyId"> & Partial<Pick<TaskFlowDeps, "limits">>, task: TaskRecord): Promise<StandingFacts> {
  const place = await queuePlaceOf(deps, task);
  return { workflow: undefined, closed: false, budgetPaused: false, failedPrepare: false, needsPerson: false, planRevisionsUsed: 0, failedChecks: false, queued: { position: place?.position ?? 1, ...(place === undefined ? {} : { reason: place.why.reason }) } };
}

export async function standingFactsOf(deps: Pick<TaskFlowDeps, "store" | "companyId"> & Partial<Pick<TaskFlowDeps, "limits" | "now">>, task: TaskRecord, extra: ExtraFacts = {}): Promise<StandingFacts> {
  return isWaitingInQueue(task) ? queuedFactsOf(deps, task) : startedFactsOf(deps, task, extra);
}

const isWaitingInQueue = (task: TaskRecord): boolean => task.queued !== undefined && task.closedAt === undefined;

const nowMsOf = (deps: Partial<Pick<TaskFlowDeps, "now">>): number => (deps.now?.() ?? new Date()).getTime();

/** The plan revisions used so far: only while the task is at its plan. */
function planRevisionsUsedBy(task: TaskRecord): number {
  const workflow = task.workflow;
  return workflow === undefined || workflow.stage !== "PLAN" ? 0 : planRevisionsUsed(task.planSelfCheck, planDocumentKindOf(workflow), workflow.artifacts.filter((entry) => entry.type === planDocumentKindOf(workflow)).length + 1);
}

async function startedFactsOf(deps: Pick<TaskFlowDeps, "store" | "companyId"> & Partial<Pick<TaskFlowDeps, "now">>, task: TaskRecord, extra: ExtraFacts): Promise<StandingFacts> {
  const workflow = task.workflow;
  const planUsed = planRevisionsUsedBy(task);
  // The merge tracking is read once for the three facts that need it (they run together, so each used to read it again).
  const tracked = trackedOnce(deps.store, deps.companyId, task);
  const [needsPerson, failedChecks, preparing, stopped, pullRequestReady, startRow, growthOwed, noCi, ciSettling] = await Promise.all([needsPersonOf(task), failedChecksOf(deps.store, deps.companyId, task, tracked), failedPrepareOf(deps, task), stoppedByPersonOf(deps, task), pullRequestMergeableOf(deps.store, deps.companyId, task, tracked), startRowOf(deps, task), growthOwedFor(deps.store, deps.companyId, task, tracked), noCiOf(deps.store, deps.companyId, task, tracked), ciSettlingOf(deps.store, deps.companyId, task, tracked, nowMsOf(deps))]);
  const [checksUnattended, mergeStanding] = await Promise.all([checksUnattendedOf(deps.store, deps.companyId, task, failedChecks, tracked), mergeStandingOf(deps.store, deps.companyId, task, pullRequestReady, nowMsOf(deps), tracked)]);
  const reviewRound = extra.reviewRound ?? reviewRoundOf(workflow);
  const reviewBlock = reviewBlockOf(workflow);
  const waiting = await waitFactsOf(deps, task, extra.wait, startRow.retry);
  return {
    ...waiting,
    workflow, closed: task.closedAt !== undefined, budgetPaused: extra.budgetPaused === true, failedPrepare: extra.failedPrepare === true || (preparing !== undefined && !stopped), ...(stopped ? {} : preparedFactsOf(preparing)), needsPerson: needsPerson || growthOwed?.state === "needs_you", planRevisionsUsed: planUsed, failedChecks,
    ...(pullRequestReady === undefined ? {} : { pullRequestReady }), ...mergeStanding, ...(checksUnattended ? { checksUnattended: true } : {}), ...noCi, ...ciSettling, ...(growthOwed === undefined ? {} : { growthOwed }), ...(reviewBlock === undefined ? {} : { reviewBlock }),
    ...(reviewRound === undefined ? {} : { reviewRound }), ...(extra.stoppedByPerson === true || stopped ? { stoppedByPerson: true } : {}), ...(extra.runLost === true ? { runLost: true } : {}),
    ...stepDueFact(startRow),
    ...projectAdminAsk(workflow),
  };
}
