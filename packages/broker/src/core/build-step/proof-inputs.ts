// OP-EVIDENCE-HOLD 1226: the inputs of a task's proof are read in ONE place, under ONE watch, for every reader of it (the description, the "Rovara" Check's verdict, the task page's counts, the all-or-nothing record, the first description at publication).
//
// THE FAULT  Each input reader keeps its own `catch` so that an input that does not exist reads as "none" (`plan-input.ts`). The same `catch` also hid an input that could not be READ, and only `readProofOfTask` watched for that: the
//            description and the counts took the failed read for "no pictures", so a requirement the picture check had disagreed with lost its lowering and read Proven (a requirement a failed page, measure or base-run read could have lowered
//            read the same way).
// THE RULE   A read that FAILED (threw, rejected, or said so with `readUnavailable`) holds every requirement for that read, by the path a failed read of the kept answers already took (`ProofContext.readsFailed`: every requirement is held
//            as "being reviewed", or "Couldn't check" for a task that ended, and no text is written from it). "No seam", "none taken" and "nothing kept" answer undefined and are NOT failures. The hold is not kept anywhere: it is the read's own
//            answer, so it ends with the next read that succeeds, and a missing optional input never holds a task.
import type { WorkflowSnapshot } from "@agentx/contracts";
import type { ProofContext } from "../proof/proof-section.js";
import { promptChecksOfTask } from "../proof/prompt-checks-reader.js";
import { watchUnavailable } from "../read-unavailable.js";
import type { TaskFlowDeps } from "../task-flow/deps.js";
import type { TaskRecord } from "../task-flow/records.js";
import { approvedCodingPlan, browserNotRunOfTask, browserPicturesOfTask, pageAssertionsOfTask, pageMeasureRunOfTask, proofContextWithBaseRuns, proofLedgerOfTask, signedInMeasureRowsOfTask, signedInRowsOfTask, statePicturesOfTask, type ApprovedPlan } from "./plan-input.js";
import { planPageMeasuresOf } from "../proof/proof-table.js";
import { promptChecksExpected } from "./prompt-checks-part.js";
import { proofWithKeptTestRules } from "./test-review-run.js";
import type { VerifiedLook } from "./verified-files.js";
import { watchedReads } from "./watched-reads.js";

/** One read that could not be made: where (the call), and the kind of error (never its message). */
export interface InputFailure { path: string; error: string }

const errorNameOf = (error: unknown): string => (error instanceof Error ? error.name : "unknown");

/** Names failed reads in a reason: the call and the kind of error, at most three, never a message (a message may hold a name or a path). */
export const inputFailureReason = (failures: ReadonlyArray<InputFailure>): string => [...new Set(failures.map((failure) => `${failure.path}:${failure.error}`))].slice(0, 3).join(",");

/** The dependencies a watched view was made of (`watchedInputs`), for the one read whose failure may be no hold (`promptChecksInput`). */
const unwatched = new WeakMap<TaskFlowDeps, TaskFlowDeps>();

/** A view of the dependencies in which every call that fails is added to `failures`. */
export function watchedInputs(deps: TaskFlowDeps, failures: InputFailure[]): TaskFlowDeps {
  const watched = watchedReads(deps, (path, error) => { failures.push({ path, error: errorNameOf(error) }); });
  unwatched.set(watched, deps);
  return watched;
}

/**
 * Runs `run` on a view of the dependencies in which every call that fails is reported, and under the watch of `readUnavailable` (a reader that keeps its own `catch` and says so). `failures` is filled as the reads go, so `run` can
 * hand it on (`proofOfTaskInputs`). A part that is simply absent (the call answers `undefined`) is never a failure.
 */
export async function watchedProofInputs<T>(deps: TaskFlowDeps, run: (watched: TaskFlowDeps, failures: InputFailure[]) => Promise<T>): Promise<{ value: T; failures: InputFailure[] }> {
  const failures: InputFailure[] = [];
  const watched = watchedInputs(deps, failures);
  const value = await watchUnavailable((source) => { failures.push({ path: source, error: "unavailable" }); }, () => run(watched, failures));
  return { value, failures };
}

/**
 * Which inputs the approved plan gives an answer a use. A read whose answer nothing would use is not made, so it can neither cost time nor hold a task. Only a plan that is READ can say so: with no plan every input is read, as before.
 */
export function inputsUsedBy(plan: ApprovedPlan | undefined): { page: boolean; measures: boolean; baseRuns: boolean } {
  const structured = plan?.structured;
  if (structured === undefined) return { page: true, measures: true, baseRuns: true };
  const measures = planPageMeasuresOf(structured).length > 0;
  return { page: (structured.pageChecks ?? []).length > 0 || measures, measures, baseRuns: (structured.checks?.proposed ?? []).length > 0 };
}

/**
 * The saved prompt checks are always read, and always shown when there are any: the warning they carry ("the plan had no prompt checks") must not go when a later tier no longer names AI code. Only what a FAILED read does depends on the task: it
 * holds when a dispatch can have carried prompt checks (`promptChecksExpected`), and is "none", as it always was, for a task that never needed them (a slow list of operations must not hold it).
 */
async function promptChecksInput(deps: TaskFlowDeps, task: TaskRecord, workflow: WorkflowSnapshot, of: { digest: string; plan: ApprovedPlan | undefined }): ReturnType<typeof promptChecksOfTask> {
  if (promptChecksExpected(of.plan, workflow)) return promptChecksOfTask(deps, task, of.digest);
  return watchUnavailable(() => undefined, () => promptChecksOfTask(unwatched.get(deps) ?? deps, task, of.digest));
}

/** The proof context of the task's current code before the kept answers are put on it: the design review's, with what the plan, the browser run and the plan's dry run kept for exactly this code. The one gather every reader uses. */
export async function proofContextOfTask(deps: TaskFlowDeps, task: TaskRecord, workflow: WorkflowSnapshot, candidateDigest: string, plan: ApprovedPlan | undefined): Promise<ProofContext | undefined> {
  const used = inputsUsedBy(plan);
  return proofContextWithBaseRuns(used.baseRuns ? deps.artifacts : undefined, workflow, await deps.designReview?.proofContext?.(deps, task, workflow).catch(() => undefined), plan, await pageAssertionsOfTask(deps, task, candidateDigest, plan), await signedInRowsOfTask(deps, task, candidateDigest, plan),
    await promptChecksInput(deps, task, workflow, { digest: candidateDigest, plan }), used.page ? await browserNotRunOfTask(deps, task, candidateDigest) : undefined, await browserPicturesOfTask(deps, task, candidateDigest), await proofLedgerOfTask(deps, task, candidateDigest, plan), await pageMeasureRunOfTask(deps, task, candidateDigest, plan),
    await signedInMeasureRowsOfTask(deps, task, candidateDigest, plan), used.measures ? await statePicturesOfTask(deps, task, candidateDigest) : undefined);
}

/** The approved plan as one read of the gather. */
export interface PlanRead { plan: ApprovedPlan | undefined; failed: boolean }

/**
 * The approved plan of the task's code, read under the watch. A task that truly has no plan (the workflow names none) has none: that is no failure. A plan the workflow names that could not be read (the store or the object did not answer,
 * the document does not match its digest) is a failed read: it is reported to the watch and answered as `failed`, never as "no plan" (a plan that cannot be read lowers nothing, and a text, a count or a verdict taken from it would read
 * every requirement as though there were none to prove).
 */
export async function planOfTask(watched: TaskFlowDeps, workflow: WorkflowSnapshot, failures: InputFailure[]): Promise<PlanRead> {
  if (!workflow.artifacts.some((artifact) => artifact.type === "plan")) return { plan: undefined, failed: false };
  try {
    return { plan: await approvedCodingPlan(watched.artifacts, workflow), failed: false };
  } catch (error) {
    // A throw out of the reader is reported by the watch too; one the plan loader raised itself (a digest that does not match) only here.
    failures.push({ path: "plan", error: errorNameOf(error) });
    return { plan: undefined, failed: true };
  }
}

/** `proofContextOfTask` with the task's kept reviews, held (`readsFailed`) when any read of the inputs failed. Call it inside `watchedProofInputs`, with its `watched` and `failures`, and the plan as `planOfTask` read it. */
export async function proofOfTaskInputs(watched: TaskFlowDeps, task: TaskRecord, workflow: WorkflowSnapshot, candidateDigest: string, input: { plan: ApprovedPlan | undefined; planFailed?: boolean; failures: ReadonlyArray<InputFailure>; known?: VerifiedLook | undefined }): Promise<ProofContext | undefined> {
  const before = input.failures.length;
  const context = await proofContextOfTask(watched, task, workflow, candidateDigest, input.plan);
  // Only the reads of the INPUTS count here: the kept reviews' own reads hold an open task by their own watch (`proofWithKeptTestRules`), and the run pack a failed read says "no report" for in its own words (`run_inclusion_no_report`).
  const inputsFailed = input.planFailed === true || input.failures.length > before;
  // Nothing to put the kept reviews on (no plan, no design review's context): a read that failed is still a failed read, and writes no text.
  if (context === undefined) return inputsFailed ? { readsFailed: true, inputsFailed: true } : undefined;
  return proofWithKeptTestRules(watched, task, workflow, context, { ...(input.known === undefined ? {} : { verified: input.known }), ...(inputsFailed ? { inputsFailed: true as const } : {}) });
}
