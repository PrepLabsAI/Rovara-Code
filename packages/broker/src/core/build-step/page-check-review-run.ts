// BV (wiring item 5): the runner of the independent review of the approved plan's MEASURE checks (the call is BV4's `page-check-review.ts`). Asked ONCE per code, beside the test and kind reviews (`changed-files.ts`
// `testReviewsInPass`, which the publication and the review pass both run), and kept in its own row (`kept-page-measure-reviews.ts`), which `proofWithKeptTestRules` reads for every page that words the proof.
//
// WHICH   Only the requirements whose verdict waits on the review alone (`pageMeasureReviewInputsOf`): the measured run is kept for this code and these checks, the change passed, a positive failed on the old code, the canary
//         was caught. Every other requirement is decided without a review, so no call is paid for it. A plan with no measure check, or a code with no measure run, asks nothing.
// WHO     The checking stage's model (`checkingModelOf`) through the install's `tierReviewCall`, metered as a test review (`meterOf`: the task's `code_review` meter, then the per-head and per-task reviewer call caps). A fresh
//         call, as rule T6 asks of the test review (the build's own model may answer it); the build's or plan's own call never counts (`pageMeasureNotReviewersOf`, read by the proof). No reviewer, no meter or no model: "not set up". An outage, a cap, a timeout or a
//         reply that does not read: "not asked". Both read "Couldn't check", never Proven.
// ONCE    Under a claim keyed by the code (`claimReview`, the test reviews' own), the row read again after the claim is taken. A row whose every verdict is final (reviewed or not set up) is never asked again; one with a "not asked"
//         is asked again on a later pass, at most `TEST_REVIEW_ATTEMPTS_MAX` times. A row asked for other measure checks or another policy is no row. Never throws.
import { DEFAULT_PAGE_MEASURE_POLICY, type PageMeasurePolicy, type PageMeasureReviewInput, type PageMeasureReviewVerdict, type WorkflowSnapshot } from "@agentx/contracts";
import type { TaskFlowDeps } from "../task-flow/deps.js";
import type { TaskRecord } from "../task-flow/records.js";
import { log } from "../task-flow/support.js";
import { workspaceKeys } from "../task-flow/workspace-location.js";
import { pageMeasureReviewDigestOf, pageMeasureReviewsKey, readKeptPageMeasureReviews, type KeptPageMeasureReviews } from "../proof/kept-page-measure-reviews.js";
import { flatClaims, planPageMeasuresOf } from "../proof/proof-table.js";
import type { ProofContext } from "../proof/proof-section.js";
import { pageMeasureReviewInputsOf, reviewPageChecks } from "./page-check-review.js";
import { checkingModelOf, tierReviewTask } from "./tier-review-calls.js";
import { TEST_REVIEW_ATTEMPTS_MAX, claimReview, meterOf, releaseClaim, testReviewClaimKey, type TestReviewRunOutcome } from "./test-review-run.js";

/** The pseudo check id the claim on a code's measure-check review is kept under (beside the test reviews' claims). */
export const PAGE_MEASURE_REVIEW_CLAIM_ID = "page-measure-review";

export interface PageMeasureReviewRunInput {
  workflow: Pick<WorkflowSnapshot, "candidate">;
  proof: ProofContext | undefined;
  /** The store the review pass is built on: a paid answer is kept there even when the call outlasted the pass. */
  paidStore?: TaskFlowDeps["store"] | undefined;
  policy?: PageMeasurePolicy | undefined;
}

/** Whether a kept row already answers every requirement now awaiting review for good: each has a verdict that is final (reviewed or not set up), or the row was asked `TEST_REVIEW_ATTEMPTS_MAX` times. */
export function pageMeasureReviewsSettled(kept: KeptPageMeasureReviews | undefined, claimIds: readonly string[]): boolean {
  if (kept === undefined) return false;
  if (kept.attempts >= TEST_REVIEW_ATTEMPTS_MAX) return true;
  return claimIds.every((claimId) => kept.verdicts.some((verdict) => verdict.claimId === claimId && verdict.status !== "not_asked"));
}

const notSetUp = (inputs: readonly PageMeasureReviewInput[]): PageMeasureReviewVerdict[] => inputs.map((reviewInput) => ({ status: "not_set_up", claimId: reviewInput.claimId }));

/** The verdicts for these requirements: the call, or for every one the reason no call could be made (no reviewer, no meter, no model). Never throws. */
export async function pageMeasureVerdictsOf(paying: TaskFlowDeps, task: TaskRecord, inputs: readonly PageMeasureReviewInput[], candidateDigest: string): Promise<PageMeasureReviewVerdict[]> {
  if (paying.tierReviewCall === undefined || paying.tierReviewMeter === undefined) return notSetUp(inputs);
  const checking = await checkingModelOf(paying, task.workspaceId).catch(() => undefined);
  if (checking === undefined) return notSetUp(inputs);
  const promptChars = JSON.stringify(inputs).length;
  return reviewPageChecks({ call: paying.tierReviewCall, model: checking, inputs, meter: meterOf(paying, task, checking, candidateDigest, promptChars) }).catch(() => inputs.map((reviewInput): PageMeasureReviewVerdict => ({ status: "not_asked", claimId: reviewInput.claimId })));
}

/** Asks the measure-check review owed for the task's current code and keeps the verdicts. `not_applicable`: nothing owed; `already`: settled; `waiting`: another asker holds the claim. Never throws. */
export function runPageMeasureReviews(deps: TaskFlowDeps, task: TaskRecord, input: PageMeasureReviewRunInput): Promise<TestReviewRunOutcome> {
  return tierReviewTask.run({ taskId: task.taskId }, () => pageMeasureReviewsOf(deps, task, input));
}

async function pageMeasureReviewsOf(deps: TaskFlowDeps, task: TaskRecord, input: PageMeasureReviewRunInput): Promise<TestReviewRunOutcome> {
  const candidateDigest = input.workflow.candidate?.digest;
  const plan = input.proof?.plan;
  const run = input.proof?.pageMeasureRun;
  if (candidateDigest === undefined || plan === undefined || run === undefined) return "not_applicable";
  const policy = input.policy ?? DEFAULT_PAGE_MEASURE_POLICY;
  const checks = planPageMeasuresOf(plan);
  const measuresDigest = pageMeasureReviewDigestOf(plan);
  const inputs = pageMeasureReviewInputsOf({ checks, claims: flatClaims(plan.claims).map((claim) => ({ claimId: claim.id, text: claim.text })), run, policy });
  if (measuresDigest === undefined || inputs.length === 0) return "not_applicable";
  const claimIds = inputs.map((reviewInput) => reviewInput.claimId);
  const paying: TaskFlowDeps = input.paidStore === undefined ? deps : { ...deps, store: input.paidStore };
  try {
    const location = await workspaceKeys(paying, task.workspaceId);
    const at = { candidateDigest, measuresDigest, policyId: policy.id };
    if (pageMeasureReviewsSettled(await readKeptPageMeasureReviews(paying, location.workspaceKey, at), claimIds)) return "already";
    const claim = testReviewClaimKey(location.workspaceKey, candidateDigest, PAGE_MEASURE_REVIEW_CLAIM_ID);
    const token = await claimReview(paying, claim, task.taskId);
    if (token === undefined) return "waiting";
    try {
      const fresh = await readKeptPageMeasureReviews(paying, location.workspaceKey, at);
      if (pageMeasureReviewsSettled(fresh, claimIds)) return "already";
      // BVW review F4: only the requirements still owed an answer are asked again; a final verdict an earlier ask kept (reviewed, not set up) stays as it was, never paid for twice nor lost to a later outage.
      const kept = (fresh?.verdicts ?? []).filter((verdict) => verdict.status !== "not_asked" && claimIds.includes(verdict.claimId));
      const owed = inputs.filter((reviewInput) => !kept.some((verdict) => verdict.claimId === reviewInput.claimId));
      const verdicts = [...kept, ...await pageMeasureVerdictsOf(paying, task, owed, candidateDigest)];
      await paying.store.put({ item: {
        ...pageMeasureReviewsKey(location.workspaceKey, candidateDigest), entityType: "PAGE_MEASURE_REVIEWS", candidateDigest, measuresDigest, policyId: policy.id, attempts: (fresh?.attempts ?? 0) + 1,
        verdicts: JSON.parse(JSON.stringify(verdicts)) as never, reviewedAt: (deps.now?.() ?? new Date()).toISOString(),
      } });
      return "reviewed";
    } finally {
      await releaseClaim(paying, claim, token);
    }
  } catch (error) {
    log(deps, { event: "page_measure_review.not_kept", taskId: task.taskId, error: error instanceof Error ? error.name : "unknown" });
    return "unavailable";
  }
}
