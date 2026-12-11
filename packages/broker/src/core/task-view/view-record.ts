// ONE-PLAN 1210 (PLAN.md section 5.2, 5.7; M3): the FULL task view, `assembleTaskView`: the reader's core (`projectTaskViewCore`, from `taskStandingFor`) plus what the task record holds, with no read of its own. The request word for word, the short
// title, where it came from, the pull requests (one per changed repo), the proof summary and the cost. Its ETag (`taskViewEtag`) is a digest of the view itself, so a page that polls with `If-None-Match` gets a bodiless 304 until something it shows changes.
//
// `version` is the workflow's own revision: it rises when the engine moves the task. A change the revision does not see (CI turns green, the queue moves) still changes the view, so a poller trusts the ETag, never the number.
import { createHash } from "node:crypto";
import { EMPTY_PROOF, proofLevelFor, taskMoneyValue, workflowSelectedChecks, type CheckResult, type ProofCheck, type ProofSummary, type TaskMoneyV1, type TaskSourceKind, type TaskRowView, type TaskView, type TaskViewCore, type TaskViewCost, type TaskViewPullRequest, type TaskWaitQuestion, type WorkflowSnapshot } from "@agentx/contracts";
import type { TaskRecord } from "../task-flow/records.js";
import { clip } from "./view.js";

/** What a caller adds that the record does not hold: the reader's share of the task's money (left out for a reader who may not see it). */
export interface TaskViewExtras {
  /** The task's money for this reader (`TaskMoneyV1`); only the spend and the limit are read. */
  money?: TaskMoneyV1 | undefined;
  /** What the pull requests' checks say, from the standing (`TaskStanding.prChecks`). */
  prChecks?: TaskViewPullRequest["checks"] | undefined;
  /** Whether this reader may message the task now (the very judgement the message route makes); absent when the deployment does not say. */
  canMessage?: boolean | undefined;
  /** The task's proof record (`proofSummaryOfTask`: the plan's requirements, the checks, the pictures and the candidate's counts). Absent when no record could be made; the view then falls back to `proofSummaryOf`. */
  proof?: ProofSummary | undefined;
}

/** Where the task was asked from, in the view's five words: the origin the server wrote, else the client the task started under. */
export function sourceKindOf(record: Pick<TaskRecord, "origin" | "client" | "slackUserId">): TaskSourceKind {
  switch (record.origin) {
    case "app": return "web";
    case "slack": return "slack";
    case "linear": return "linear";
    case "github_issue": return "github";
    case undefined: return record.slackUserId !== undefined || record.client === "slack" ? "slack" : record.client === "app" ? "web" : "api";
    default: return "api";
  }
}

type Verification = NonNullable<WorkflowSnapshot["verification"]>["results"][number];
const COULD_NOT_RUN_WHY = "The check could not run.";

/** One recorded check result as the proof record words it: a check that could not run is never a pass or a failure of the change. */
function checkOf(result: Verification, name: string): ProofCheck {
  const ran = result.broken !== true && result.programNotFound !== true && result.neverStarted !== true && result.status !== "UNKNOWN";
  const outcome: CheckResult = result.status === "PASS" ? "pass" : !ran ? "could_not_run" : result.alreadyFailing === true ? "failing_before" : "fail";
  return { name, result: outcome, ...(outcome === "could_not_run" ? { reason: result.reason ?? COULD_NOT_RUN_WHY } : {}), link: "" };
}

/**
 * The proof summary from what the task already records: each check's result, and the level worked out by `proofLevelFor`. The plan's requirements are not tied to checks here (that is the proof record's lane, M4), so nothing is claimed
 * "proven" from this alone, and the "Not checked" list says so: a task with passing checks reads "not proven" until the requirement table feeds this function.
 */
export function proofSummaryOf(workflow: Pick<WorkflowSnapshot, "verification"> & Partial<Pick<WorkflowSnapshot, "checkPolicy">> | undefined): ProofSummary {
  if (workflow === undefined) return EMPTY_PROOF;
  // A check is named as the plan named it (its label), never by its internal id ("readiness:0"); one the policy does not list is "Check 3".
  const labels = new Map(workflowSelectedChecks(workflow.checkPolicy).map((check) => [check.id, check.label]));
  const checks = (workflow.verification?.results ?? []).map((result, index) => checkOf(result, labels.get(result.checkId) ?? `Check ${index + 1}`));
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
function costOf(money: TaskMoneyV1 | undefined): TaskViewCost | undefined {
  const spent = money === undefined ? undefined : taskMoneyValue(money.spentMicros);
  const limit = money === undefined ? undefined : taskMoneyValue(money.stop.taskMaximumMicros);
  return spent === undefined || limit === undefined ? undefined : { spentUsd: spent / MICROS, limitUsd: limit / MICROS };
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

/** The full task view for one reader: the core the standing computed, and the record's own facts. No read; the caller passes the money it already holds. */
export function assembleTaskView(record: TaskRecord, core: TaskViewCore, extras: TaskViewExtras = {}): TaskView {
  const cost = costOf(extras.money);
  const questions = core.wait?.code === "QUESTION" ? questionsOf(record.workflow) : undefined;
  return {
    id: record.taskId, version: record.workflow?.revision ?? 0,
    project: { id: record.project, name: record.project },
    source: { kind: sourceKindOf(record), requestedBy: { id: record.developerId, name: record.developerName } },
    asked: record.requestText ?? record.title, title: clip(record.title, 80),
    ...core, ...(questions === undefined || core.wait === undefined ? {} : { wait: { ...core.wait, questions } }),
    proof: extras.proof ?? proofSummaryOf(record.workflow),
    ...(cost === undefined ? {} : { cost }),
    prs: pullRequestsOf(record.workflow, extras.prChecks ?? "none"),
    proofHere: "", updatedAt: record.updatedAt, ...(extras.canMessage === undefined ? {} : { canMessage: extras.canMessage }),
  };
}

/** What a work-list row carries of the view: the same core the task read serves, with the task's id and the workflow's revision as its version (the same number the full view carries). */
export const taskRowViewOf = (taskId: string, workflow: Pick<WorkflowSnapshot, "revision"> | undefined, core: TaskViewCore): TaskRowView => ({ id: taskId, version: workflow?.revision ?? 0, ...core });

/** The ETag of a view: its version and a digest of the whole view for this reader, quoted. An unchanged view answers the same tag, so `If-None-Match` gets a 304. */
export function taskViewEtag(view: TaskView): string {
  return `"${view.version}-${createHash("sha256").update(JSON.stringify(view)).digest("hex").slice(0, 16)}"`;
}
