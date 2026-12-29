// The kind review's runner (Batch P, lane P3; the call is `kind-review.ts`). Asked ONCE per candidate, beside the test reviews (`changed-files.ts` `testReviewsInPass`, which the publication and the merge sweep both run), and kept
// in the test reviews' own row under `kindReviewKeyFor(claimId)`, so every read of the proof (`proofWithKeptTestRules`) already carries it and the sweep's "settled" reading already counts it.
//
// WHICH   Every requirement the planner tagged `detail`, `file-text` or `placement` with no settled kind answer under its key for its current words (`requirementTextDigest`). A plan with none asks nothing.
// WHO     The checking stage's model (`checkingModelOf`), through the install's `tierReviewCall`, metered and counted exactly as a test review (`meterOf`: the task's meter, then the per-head and per-task reviewer call caps). No meter,
//         no review.
// ONCE    Under a claim (`claimReview`) keyed by the code and the pseudo check id, the row read again after the claim is taken, the owed keys noted before the call (`noteOwed`), and every answer written by its own key (`keepReview`).
//         A paid answer (or a failure that is final) is never asked again; an unpaid one is asked on a later pass, at most `TEST_REVIEW_ATTEMPTS_MAX` times. Never throws.
import { isTestPath } from "@agentx/contracts";
import { workspaceKeys } from "../task-flow/workspace-location.js";
import type { TaskFlowDeps } from "../task-flow/deps.js";
import type { TaskRecord } from "../task-flow/records.js";
import { log } from "../task-flow/support.js";
import { KIND_REVIEW_CHECK_ID, kindReviewKeyFor } from "../proof/row-kind.js";
import { REVIEW_PATCH_MAX_CHARS, REVIEW_TIMEOUT_MS } from "../decisions/tier-reviewer.js";
import { checkingModelOf, tierReviewTask } from "./tier-review-calls.js";
import { kindReviewPromptBytes, kindReviewRequirementsOf, reviewKinds, type KindReviewedRequirement } from "./kind-review.js";
import type { TestReviewAnswers } from "./test-review.js";
import { fileHeadOf, severalRepositoriesIn } from "./test-review-context.js";
import {
  TEST_REVIEW_COMMIT_MARGIN_MS, TEST_REVIEW_GAVE_UP, TEST_REVIEW_START_MIN_MS, addedTextOf, claimReviewNoting, formatOffForAny, outcomeAfterCut, reviewCallEstimateMs, reviewCallFits, claimTextsOf, clearStaleRow, isSettledIn, keepReview, meterOf, noteOwed, proofRulesOf, readKeptRow, releaseClaim, requirementTextDigest, testReviewClaimKey, testSourcesOf,
  type TestReviewRunInput, type TestReviewRunOutcome,
} from "./test-review-run.js";

/** Re-exported: it lives beside the kind review's call (`kind-review.ts`) so the proof readers can use it without an import cycle. */
export { kindReviewRequirementsOf };

/** The most characters of one file's added text shown to the kind reviewer. All of them together are bounded by `REVIEW_PATCH_MAX_CHARS`. */
const ADDED_FILE_MAX_CHARS = 20_000;

/** The lines the change added to its non-test files, each headed `--- <path>`, bounded (a file's text is cut, never left out silently: the cut shows as the end of its text). */
export function addedNonTestTextOf(files: TestReviewRunInput["files"]): string {
  const parts: string[] = [];
  let total = 0;
  const several = severalRepositoriesIn(files);
  for (const file of files) {
    if (isTestPath(file.path) || file.status === "removed") continue;
    const added = addedTextOf(file.patch ?? "").slice(0, ADDED_FILE_MAX_CHARS);
    if (added.trim() === "") continue;
    const part = `${fileHeadOf(file, several)}\n${added}`;
    if (total + part.length > REVIEW_PATCH_MAX_CHARS) break;
    total += part.length;
    parts.push(part);
  }
  return parts.join("\n");
}

/**
 * OP-FIVE: whether the kind review still owes this code an answer: a tagged requirement with no settled kind answer under its key for its current words. The pass reads it to hold a re-ask after a cut test-review answer while another review
 * is owed. A code with no tagged requirement owes none; a row that cannot be read is not "owed" (nothing waits on a guess). Never throws.
 */
export async function kindReviewsOwed(deps: TaskFlowDeps, task: TaskRecord, input: Pick<TestReviewRunInput, "workflow" | "proof">): Promise<boolean> {
  const digest = input.workflow.candidate?.digest;
  const plan = input.proof?.plan;
  if (digest === undefined || plan === undefined) return false;
  const all = kindReviewRequirementsOf(plan.claims);
  if (all.length === 0) return false;
  try {
    const kept = await readKeptRow(deps, (await workspaceKeys(deps, task.workspaceId)).workspaceKey, digest, proofRulesOf(input.proof?.testProof), claimTextsOf(plan));
    return all.some((requirement) => kept === undefined || !isSettledIn(kept, kindReviewKeyFor(requirement.id)));
  } catch {
    return false;
  }
}

/** Asks the kind review owed for the task's current code and keeps the answers. `not_applicable`: nothing owed (no tagged detail or file-text row); `already`: every one settled. Never throws. */
export function runKindReviews(deps: TaskFlowDeps, task: TaskRecord, input: TestReviewRunInput): Promise<TestReviewRunOutcome> {
  return tierReviewTask.run({ taskId: task.taskId }, () => kindReviewsOf(deps, task, input));
}

/**
 * A pass that ends at `endsAt` has too little time left to start the kind review: under `TEST_REVIEW_START_MIN_MS`, or (Batch TR) less than its call is expected to take, from the prompt it would send (`reviewCallFits`). A pass with
 * no end known never has.
 */
function tooLateToStart(deps: Pick<TaskFlowDeps, "now">, endsAt: number | undefined, call: { requirements: readonly KindReviewedRequirement[]; addedText: string }): boolean {
  if (endsAt === undefined) return false;
  const nowMs = (deps.now?.() ?? new Date()).getTime();
  const bytes = kindReviewPromptBytes(call);
  return endsAt - nowMs < TEST_REVIEW_START_MIN_MS || (bytes !== undefined && !reviewCallFits(endsAt, nowMs, reviewCallEstimateMs(bytes)));
}

/** Batch TR: put off for want of time (never when the sweep ends the reviews, D2), the task gets the first claim at the start of the review pass's next pass. */
function putOffForTime(deps: Pick<TaskFlowDeps, "now">, input: TestReviewRunInput, owed: readonly KindReviewedRequirement[]): boolean {
  if (input.giveUp === true || !tooLateToStart(deps, input.endsAt, { requirements: owed, addedText: addedNonTestTextOf(input.files) })) return false;
  input.onNeedsTime?.();
  return true;
}

/** The test text the row keeps: from the files given; ending with no diff to read (the sweep's give-up on a kept row), the text the row kept for this same code, never an empty text that would change a rule's reading (as the test reviews do, `sourcesFor`). */
function kindTestSources(input: TestReviewRunInput, kept: Awaited<ReturnType<typeof readKeptRow>>): ReturnType<typeof testSourcesOf> {
  const given = testSourcesOf(input.files);
  return input.giveUp === true && given.length === 0 ? [...(kept?.rules.testSources ?? [])] : given;
}

async function kindReviewsOf(deps: TaskFlowDeps, task: TaskRecord, input: TestReviewRunInput): Promise<TestReviewRunOutcome> {
  const { workflow, proof } = input;
  const digest = workflow.candidate?.digest;
  const plan = proof?.plan;
  if (proof === undefined || plan === undefined || digest === undefined) return "not_applicable";
  const all = kindReviewRequirementsOf(plan.claims);
  if (all.length === 0) return "not_applicable";
  try {
    const location = await workspaceKeys(deps, task.workspaceId);
    const texts = claimTextsOf(plan);
    const kept = await readKeptRow(deps, location.workspaceKey, digest, proofRulesOf(proof.testProof), texts);
    const owed = all.filter((requirement) => kept === undefined || !isSettledIn(kept, kindReviewKeyFor(requirement.id)));
    if (owed.length === 0) return "already";
    // D2 (W9): the sweep ends the reviews still owed (`giveUp`, two hours after the code was verified): the kind review is kept as a final "couldn't check" too, with no call, and never put off for time (TR2: a kind review
    // put off on every pass kept the row unsettled, so the end was tried again every pass and the card read "Checking" for good).
    const givingUp = input.giveUp === true;
    if (putOffForTime(deps, input, owed)) return "waiting";
    const paying: TaskFlowDeps = input.paidStore === undefined ? deps : { ...deps, store: input.paidStore };
    const testSources = kindTestSources(input, kept);
    // A row kept under older rules is cleared first (only while it is still older: the call is a condition write), as the test reviews do before they note what they owe.
    if (kept?.stale === true) await clearStaleRow(paying, location.workspaceKey, digest);
    await noteOwed(paying, location.workspaceKey, digest, testSources, owed.map((requirement) => kindReviewKeyFor(requirement.id)));
    const claim = testReviewClaimKey(location.workspaceKey, digest, KIND_REVIEW_CHECK_ID);
    const claimed = await claimReviewNoting(paying, claim, task.taskId);
    if (claimed === undefined) return "waiting";
    const { token, tookOver } = claimed;
    try {
      return await askUnderClaim(paying, task, { input, digest, workspace: location.workspaceKey, texts, owed, testSources, givingUp, tookOver });
    } finally {
      await releaseClaim(paying, claim, token);
    }
  } catch (error) {
    log(deps, { event: "kind_review.not_kept", taskId: task.taskId, error: error instanceof Error ? error.name : "unknown" });
    return error instanceof Error && error.name === "PassBudgetExhausted" ? "waiting" : "unavailable";
  }
}

/** Under the claim: the row read again, the still-owed requirements asked (or the reason no call could be made kept for each), and the answers kept by their own keys. */
async function askUnderClaim(paying: TaskFlowDeps, task: TaskRecord, at: { input: TestReviewRunInput; digest: string; workspace: Parameters<typeof keepReview>[1]; texts: ReturnType<typeof claimTextsOf>; owed: readonly KindReviewedRequirement[]; testSources: ReturnType<typeof testSourcesOf>; givingUp: boolean; tookOver: boolean }): Promise<TestReviewRunOutcome> {
  const { input, digest, workspace } = at;
  const fresh = await readKeptRow(paying, workspace, digest, proofRulesOf(input.proof?.testProof), at.texts);
  const asking = at.owed.filter((requirement) => fresh === undefined || !isSettledIn(fresh, kindReviewKeyFor(requirement.id)));
  if (asking.length === 0) return "already";
  const answers = at.givingUp ? givenUp(asking) : await kindAnswersOf(paying, task, { asking, addedText: addedNonTestTextOf(input.files), digest, endsAt: input.endsAt, formatOff: formatOffForAny(fresh, asking.map((requirement) => kindReviewKeyFor(requirement.id)), at.tookOver) });
  await keepReview(paying, workspace, digest, {
    answers: asking.map((requirement) => {
      const key = kindReviewKeyFor(requirement.id);
      return { key, outcome: outcomeAfterCut(fresh?.rules.reviews[key], answers[requirement.id] ?? { ran: false, failure: "not_answered" }), attempts: (fresh?.attempts[key] ?? 0) + 1, asked: requirementTextDigest(requirement.text) };
    }),
    testSources: at.testSources,
  });
  return "reviewed";
}

/** D2 (W9): every requirement still owed a kind answer, kept as given up on (`TEST_REVIEW_GAVE_UP`, final: "couldn't check"); no call is made. */
const givenUp = (asking: readonly KindReviewedRequirement[]): TestReviewAnswers => Object.fromEntries(asking.map((requirement) => [requirement.id, { ran: false as const, failure: TEST_REVIEW_GAVE_UP }]));

/** The kind review's answers: the call, or for every requirement the reason it could not be made (no reviewer, no meter, no model, an error). Never a pass without a call. */
async function kindAnswersOf(paying: TaskFlowDeps, task: TaskRecord, at: { asking: readonly KindReviewedRequirement[]; addedText: string; digest: string; formatOff: boolean; endsAt: number | undefined }): Promise<TestReviewAnswers> {
  const all = (failure: string): TestReviewAnswers => Object.fromEntries(at.asking.map((requirement) => [requirement.id, { ran: false as const, failure }]));
  const checking = await checkingModelOf(paying, task.workspaceId).catch(() => undefined);
  const call = paying.tierReviewCall;
  if (call === undefined) return all("no_reviewer");
  if (paying.tierReviewMeter === undefined) return all("no_meter");
  if (checking === undefined) return all("no_model");
  // The pass's own end cuts the call (as the test reviews' `answersOf`): the function never ends in the middle of it.
  const callMs = at.endsAt === undefined ? undefined : Math.min(REVIEW_TIMEOUT_MS, at.endsAt - (paying.now?.() ?? new Date()).getTime() - TEST_REVIEW_COMMIT_MARGIN_MS);
  return reviewKinds({ call, model: checking, ...(callMs === undefined ? {} : { timeoutMs: callMs, ...(callMs < REVIEW_TIMEOUT_MS ? { cutByPassEnd: true as const } : {}) }), requirements: at.asking, ...(at.formatOff ? { formatOff: true as const } : {}), addedText: at.addedText, meter: meterOf(paying, task, checking, at.digest, at.addedText.length), onUnreadable: (note) => { log(paying, { event: "kind_review.unreadable", taskId: task.taskId, ...note }); } }).catch(() => all("review_error"));
}
