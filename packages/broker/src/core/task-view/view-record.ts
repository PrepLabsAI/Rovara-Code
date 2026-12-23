// ONE-PLAN 1210 (PLAN.md section 5.2, 5.7; M3): the FULL task view, `assembleTaskView`: the reader's core (`projectTaskViewCore`, from `taskStandingFor`) plus what the task record holds, with no read of its own. The request word for word, the short
// title, where it came from, the pull requests (one per changed repo), the proof summary and the cost. Its ETag (`taskViewEtag`) is a digest of the view itself, so a page that polls with `If-None-Match` gets a bodiless 304 until something it shows changes.
//
// `version` is the workflow's own revision: it rises when the engine moves the task. A change the revision does not see (CI turns green, the queue moves) still changes the view, so a poller trusts the ETag, never the number.
import { createHash } from "node:crypto";
import { CI_SETTLING_WORDS, EMPTY_PROOF, PULL_REQUEST_OPEN_LABEL, RESULTS_ARE_IN_LABEL, TASK_VIEW_TITLE_MAX, proofResultsAreIn, actionableProof, mergeAskOf, withMergeAsk, TASK_VIEW_ANSWER_SOURCES_MAX, TASK_VIEW_ANSWER_TEXT_MAX, plainAnswerText, proofLevelFor, taskMoneyValue, workflowAnswer, type TaskViewAnswer, type CheckResult, type PlanCardView, type ProofCheck, type ProofSummary, type TaskMoneyV1, type TaskSourceKind, type TaskRowView, type TaskView, type TaskViewApproval, type TaskViewCore, type TaskViewCost, type TaskViewStage, type TaskViewMergeApproval, type TaskViewOverride, type TaskViewNeeds, type TaskViewStep, type TaskViewGrowthFindings, type TaskViewPullRequest, type TaskViewSpendSource, type TaskWaitQuestion, type WorkflowSnapshot } from "@agentx/contracts";
import type { TaskRecord } from "../task-flow/records.js";
import { sourceOfRecord } from "../sources/registry.js";
import { clip, stageOf } from "./view.js";
import { askedWords } from "./asked-words.js";

/** What a caller adds that the record does not hold: the reader's share of the task's money (left out for a reader who may not see it). */
export interface TaskViewExtras {
  /** The task's money for this reader (`TaskMoneyV1`); only the spend and the limit are read. */
  money?: TaskMoneyV1 | undefined;
  /** What the pull requests' checks say, from the standing (`TaskStanding.prChecks`). */
  prChecks?: TaskViewPullRequest["checks"] | undefined;
  /** Whether this reader may message the task now (the very judgement the message route makes); absent when the deployment does not say. */
  canMessage?: boolean | undefined;
  /** The plan card the reader sees (`planCardViewOf`): present only while the task waits on the approval of a document. */
  card?: PlanCardView | undefined;
  /** Why there is no card while the task waits on a document (`CARD_UNAVAILABLE` words): the view says so, and never falls back without a word. */
  cardUnavailable?: string | undefined;
  /** The proof record of the task's current code (`proofSummaryOfTask`): the requirements with their states and reasons, the checks, the pictures and the summary box. Absent: the checks-only summary below is served. */
  proof?: ProofSummary | undefined;
  /** What `view-more.ts` works out from facts the route resolved: who approved, who may decide, what Merge asks, and Home's "needs you" item. Each is left out when its fact is not there. */
  approvedBy?: TaskViewApproval | undefined;
  deciders?: string | undefined;
  mergeApproval?: TaskViewMergeApproval | undefined;
  needs?: TaskViewNeeds | undefined;
  /** The merge ask table's answer for this pull request (`mergeAskOf`), where the caller knows more than the proof alone (a repo with no CI). Absent: the table is asked of `proof` here. */
  mergeAsk?: ReturnType<typeof mergeAskOf> | undefined;
  /** The overrides on the task (`viewOverridesOf`), for every reader of the view. */
  overrides?: TaskViewOverride[] | undefined;
  /** The model each step ran on (`viewStepsOf`). */
  steps?: TaskViewStep[] | undefined;
  /** Whether Ask is on for this reader (`canAskOf`); absent when the deployment does not say. */
  canAsk?: boolean | undefined;
  /** What a grown change's reviews found, while that is the stop (`growthFindingsOf`). */
  growthFindings?: TaskViewGrowthFindings | undefined;
}

/** Where the task was asked from, in the view's five words (the registry's reading, `sourceOfRecord`). */
export function sourceKindOf(record: Pick<TaskRecord, "origin" | "client" | "slackUserId" | "ticket">): TaskSourceKind {
  return sourceOfRecord(record).kind;
}

type Verification = NonNullable<WorkflowSnapshot["verification"]>["results"][number];
const COULD_NOT_RUN_WHY = "The check could not run.";

/** One recorded check result as the proof record words it: a check that could not run is never a pass or a failure of the change. */
function checkOf(result: Verification): ProofCheck {
  const ran = result.broken !== true && result.programNotFound !== true && result.neverStarted !== true && result.status !== "UNKNOWN";
  const outcome: CheckResult = result.status === "PASS" ? "pass" : !ran ? "could_not_run" : result.alreadyFailing === true ? "failing_before" : "fail";
  return { name: result.checkId, result: outcome, ...(outcome === "could_not_run" ? { reason: result.reason ?? COULD_NOT_RUN_WHY } : {}), link: "" };
}

/**
 * The proof summary from what the task already records: each check's result, and the level worked out by `proofLevelFor`. The plan's requirements are not tied to checks here (that is the proof record's lane, M4), so nothing is claimed
 * "proven" from this alone, and the "Not checked" list says so: a task with passing checks reads "not proven" until the requirement table feeds this function.
 */
export function proofSummaryOf(workflow: Pick<WorkflowSnapshot, "verification" | "candidate"> | undefined): ProofSummary {
  // A task that built nothing (closed at its plan, or before its first check) claims nothing: no "couldn't check" and no "1 thing not checked" for work that never existed.
  if (workflow === undefined || (workflow.verification === undefined && workflow.candidate === undefined)) return EMPTY_PROOF;
  const checks = (workflow.verification?.results ?? []).map(checkOf);
  return {
    level: proofLevelFor([], checks), requirements: [], checks, pictures: [],
    notChecked: [{ what: "Each part of the request", why: "The checks that ran are listed, but they are not yet tied to each requirement of the request." }],
  };
}

const PR_STATE: Readonly<Record<string, TaskViewPullRequest["state"]>> = { UNKNOWN: "open", OPEN: "open", CLOSED: "closed", MERGED: "merged" };
const pullRequestsOf = (workflow: Pick<WorkflowSnapshot, "pullRequests"> | undefined, checks: TaskViewPullRequest["checks"]): TaskViewPullRequest[] =>
  (workflow?.pullRequests ?? []).slice(0, 20).map((pull) => {
    const state = PR_STATE[pull.state] ?? "open";
    return { repo: pull.repositoryId, url: pull.url, number: pull.number, state, checks: state === "open" ? checks : "none" };
  });

const MICROS = 1_000_000;
/** The billing a spend was booked under, as the AI source it came through: Rovara's own (billed to the company) or the company's own key (an external provider). Exempt or unreadable parts are left out, never counted as either. */
const SOURCE_OF_BILLING: Readonly<Record<string, string>> = { customer: "rovara", external_provider: "own_key" };

/** What the task spent through each AI source, from the allocations of its money record, biggest first; absent when no allocation says (a split is never guessed). */
export function spendBySourceOf(money: TaskMoneyV1): TaskViewSpendSource[] | undefined {
  const totals = new Map<string, number>();
  for (const allocation of money.allocations) {
    const source = SOURCE_OF_BILLING[allocation.billing];
    const value = taskMoneyValue(allocation.usageValueMicros);
    if (source !== undefined && value !== undefined) totals.set(source, (totals.get(source) ?? 0) + value);
  }
  const rows = [...totals].filter(([, micros]) => micros > 0).sort((a, b) => b[1] - a[1]).map(([source, micros]) => ({ source, usd: micros / MICROS }));
  return rows.length === 0 ? undefined : rows;
}

export function costOf(money: TaskMoneyV1 | undefined, estimate?: { lowUsd: number; highUsd: number }): TaskViewCost | undefined {
  const spent = money === undefined ? undefined : taskMoneyValue(money.spentMicros);
  const limit = money === undefined ? undefined : taskMoneyValue(money.stop.taskMaximumMicros);
  if (money === undefined || spent === undefined || limit === undefined) return undefined;
  const bySource = spendBySourceOf(money);
  return { spentUsd: spent / MICROS, limitUsd: limit / MICROS, ...(estimate === undefined ? {} : { estimate: { lowUsd: estimate.lowUsd, highUsd: estimate.highUsd } }), ...(bySource === undefined ? {} : { bySource }) };
}

/** The questions a QUESTION gate asks, from the task's own record (Understand's open round), with their options. Nothing when the task holds no questions. */
function questionsOf(workflow: Pick<WorkflowSnapshot, "intent"> | undefined): TaskWaitQuestion[] | undefined {
  const assessment = workflow?.intent?.assessment;
  if (assessment?.kind !== "questions") return undefined;
  return assessment.questions.map((question) => ({
    id: question.id, text: clip(question.text, 300),
    ...(question.options === undefined ? {} : { options: question.options.map((option) => ({ id: option.id, label: option.label })) }),
    ...(question.recommended === undefined ? {} : { recommended: question.recommended }),
  }));
}

/**
 * The capability sentence the Give work page shows ("Proof here: tests and pictures."), worked out from the ONE proof record the view carries: tests when a check ran and passed, or a proven requirement stands on a check (a failed or could-not-run check is no proof), pictures when the browser run kept
 * any. Nothing when the record holds neither (a task before its first check), so the page never claims a kind of proof the record does not have.
 */
export function proofHereOf(proof: ProofSummary): string {
  const tests = proof.checks.some((check) => check.result === "pass") || proof.requirements.some((requirement) => requirement.status === "proven" && requirement.evidence.some((item) => item.kind === "check"));
  const pictures = proof.pictures.length > 0;
  return !tests && !pictures ? "" : `Proof here: ${tests && pictures ? "tests and pictures" : tests ? "tests" : "pictures"}.`;
}

const STAGE_ORDER: readonly TaskViewStage[] = ["plan", "build", "proof", "pull_request", "done"];

/**
 * The last stage a finished task really reached, from what it recorded: a pull request means it got to the pull request, a check or a review means proof, a built candidate means build, and anything else the plan (a task closed or rejected at
 * its plan reached `plan`). The workflow's own stage counts while it names one before the end. Only the `done` view carries it.
 */
export function stageReachedOf(workflow: Pick<WorkflowSnapshot, "stage" | "outcome" | "candidate" | "verification" | "reviews" | "pullRequests"> | undefined): TaskViewStage {
  if (workflow === undefined) return "plan";
  const own = stageOf(workflow.stage, false);
  const found: TaskViewStage = workflow.outcome === "MERGED" || (workflow.pullRequests?.length ?? 0) > 0 ? "pull_request"
    : workflow.verification !== undefined || (workflow.reviews?.length ?? 0) > 0 ? "proof" : workflow.candidate !== undefined ? "build" : "plan";
  const reached = own === "done" ? found : (STAGE_ORDER.indexOf(own) > STAGE_ORDER.indexOf(found) ? own : found);
  return reached;
}

/** E-5: what a question-only task answered, for every surface: the words (plain text, bounded) and where they came from. Only a task that ended ANSWERED has one. */
export function answerOfWorkflow(workflow: TaskRecord["workflow"]): TaskViewAnswer | undefined {
  const answer = workflow === undefined ? undefined : workflowAnswer(workflow);
  if (answer === undefined) return undefined;
  const text = Array.from(plainAnswerText(answer.answer)).slice(0, TASK_VIEW_ANSWER_TEXT_MAX).join("");
  return text === "" ? undefined : { text, sources: answer.sources.slice(0, TASK_VIEW_ANSWER_SOURCES_MAX).map((source) => ({ repository: source.repository, path: source.path, ...(source.line === undefined ? {} : { line: source.line }) })) };
}

/** The full task view for one reader: the core the standing computed, and the record's own facts. No read; the caller passes the money it already holds. */
/** The members of a record that have a value; an undefined one is left out of the view, so a reader never sees a key it cannot use. */
const presentOnly = <T extends Record<string, unknown>>(members: T): Partial<T> => Object.fromEntries(Object.entries(members).filter(([, value]) => value !== undefined)) as Partial<T>;

/**
 * FX3 item 6 (CW, beta 12-22): while the draft pull request waits to learn whether the repository has CI, the card said "Draft pull request open · checking whether this repository has CI to wait for" under final-looking counts. When every
 * requirement result is in, the line says so first: "Results are in · checking whether this repository has CI to wait for." Only that state's words change; with a result still coming in the line is as it was, and the counts are not touched.
 */
function withResultsAreIn(core: TaskViewCore, proof: TaskView["proof"]): TaskViewCore {
  const draftLine = `${PULL_REQUEST_OPEN_LABEL.draft} · ${CI_SETTLING_WORDS}.`;
  if (core.pullRequestOpen !== "draft" || core.headline !== draftLine || !proofResultsAreIn(proof)) return core;
  return { ...core, headline: `${RESULTS_ARE_IN_LABEL} · ${CI_SETTLING_WORDS}.` };
}

/** The proof record the view serves: the caller's, else the checks-only summary of the workflow. */
const proofOfExtras = (extras: TaskViewExtras, record: TaskRecord): ProofSummary => extras.proof ?? proofSummaryOf(record.workflow);

export function assembleTaskView(record: TaskRecord, original: TaskViewCore, extras: TaskViewExtras = {}): TaskView {
  // A pull request that waits to be merged says what the one merge ask table says for how much of it is proven (never "Ready to merge" for work that is not): the same words on the page, the lists, Slack and Linear. With no proof record read
  // (`extras.proof` absent) it asks for a review, never for a merge.
  const core = withResultsAreIn(withMergeAsk(original, extras.mergeAsk ?? mergeAskOf(extras.proof)), proofOfExtras(extras, record));
  const cost = costOf(extras.money, record.runEstimate === undefined ? undefined : { lowUsd: record.runEstimate.lowUsd, highUsd: record.runEstimate.highUsd });
  const questions = core.wait?.code === "QUESTION" ? questionsOf(record.workflow) : undefined;
  const proof = actionableProof(proofOfExtras(extras, record));
  return {
    id: record.taskId, version: record.workflow?.revision ?? 0,
    project: { id: record.project, name: record.project },
    source: { ...sourceOfRecord(record), requestedBy: { id: record.developerId, name: record.developerName } },
    asked: (record.requestText === undefined ? "" : askedWords(record.requestText)) || record.title, title: clip(record.title, TASK_VIEW_TITLE_MAX),
    ...core, ...(core.stage === "done" ? { reached: stageReachedOf(record.workflow) } : {}), ...(core.outcome === "answered" ? presentOnly({ answer: answerOfWorkflow(record.workflow) }) : {}), ...(questions === undefined || core.wait === undefined ? {} : { wait: { ...core.wait, questions } }),
    proof,
    ...(cost === undefined ? {} : { cost }),
    prs: pullRequestsOf(record.workflow, extras.prChecks ?? "none"),
    proofHere: proofHereOf(proof), updatedAt: record.updatedAt,
    // The members the page may add when it has them: left out (never null or empty) when this install does not serve them.
    ...presentOnly({ canMessage: extras.canMessage, card: extras.card, approvedBy: extras.approvedBy, deciders: extras.deciders, mergeApproval: extras.mergeApproval, needs: extras.needs, overrides: extras.overrides, steps: extras.steps, canAsk: extras.canAsk, growthFindings: extras.growthFindings }),
    ...(extras.card !== undefined || extras.cardUnavailable === undefined || core.wait?.code !== "PLAN_APPROVAL" ? {} : { cardUnavailable: extras.cardUnavailable }),
  };
}

/** What a work-list row carries of the view: the same core the task read serves, with the task's id and the workflow's revision as its version (the same number the full view carries). */
export const taskRowViewOf = (taskId: string, workflow: Pick<WorkflowSnapshot, "revision"> | undefined, core: TaskViewCore): TaskRowView => ({ id: taskId, version: workflow?.revision ?? 0, ...core });

/** The ETag of a view: its version and a digest of the whole view for this reader, quoted. An unchanged view answers the same tag, so `If-None-Match` gets a 304. */
export function taskViewEtag(view: TaskView): string {
  return `"${view.version}-${createHash("sha256").update(JSON.stringify(view)).digest("hex").slice(0, 16)}"`;
}
