// BV9W (review BVW F1, one mechanism for BV9P F2 and the measure reviews): the reviews the reviews pass owes a code beside the reviews of Rovara's own tests, each of which can hold a row (the merge gate's pending flag)
// while it is owed:
//   - the picture check (`vision-review.ts`): a proven row with pictures and no settled read is held as `picture_check_pending`;
//   - the independent review of the plan's measure checks (`page-check-review-run.ts`): a row the measure rule reads as `review_not_asked` is held;
//   - BVW2: the independent review of the plan's SIGNED-IN measure checks (the same runner's `sm` family): a row the signed-in measure rule reads as `review_not_asked` is held the same way, and ends the same way.
//
// THE RULE    A held row always has its task due, and every hold ends:
//   - OWED      `owedOf(proof)` reads the held rows from the proof every surface reads (`descriptionInputsOf` -> `proofWithKeptTestRules`), so the merge job's note and the pass see exactly the rows the table holds (`changed-files.ts`
//               `reviewsStateOf`, `noteReviewsOwed`, `reviewOwedTests`).
//   - ASKED     by the pass like the test reviews (its claim, the pass's time, Batch TR's estimate gate), also once the test reviews are settled or ended (`owedReviewsAfterTests`).
//   - ENDED     each by its own bounds: its attempts (`VISION_REVIEW_ATTEMPTS_MAX` / `TEST_REVIEW_ATTEMPTS_MAX`), or its own time (`TEST_REVIEW_GIVE_UP_MS` from `owedSince`, when it was first owed: never from the verify, so a review first owed
//               late is still asked). The end keeps a final "couldn't check" (`gave_up`) with NO call, and the pending flag drops.
// DEEP-CHECK-FU-1220 Issue 5 (beta BV-17): the review of Rovara's own tests is held to the same rule. Its asker, attempts and end are its own (`test-review-run.ts`, `changed-files.ts` `reviewOwedTests`, W9's time from the verify),
// but whether a row waits on it is read from the same table (`testReviewHeldOf`), never from the kept row alone: a kept row whose answers are all settled said "settled" while the table still held 2 requirements on keys no asker had
// asked or noted, so the task was never due and W9's end never ran.
import { testReviewKeyForRequirement, type DocumentKey, type WorkflowSnapshot } from "@agentx/contracts";
import { proofParts, type ProofContext } from "../proof/proof-section.js";
import { planRuleCheckProves } from "../proof/proof-table.js";
import type { ChangedFilesRead } from "../proof/pull-request-body.js";
import type { TaskFlowDeps } from "../task-flow/deps.js";
import type { TaskRecord } from "../task-flow/records.js";
import { pageMeasureOwedOf, pageMeasureOwedSince, runPageMeasureReviews, runSignedInMeasureReviews, signedInMeasureOwedOf } from "./page-check-review-run.js";
import { claimTextsOf, isSettledIn, keepReview, proofRulesOf, readKeptRow, requirementTextDigest, rowThatCounts, TEST_REVIEW_GAVE_UP, type TestReviewRunOutcome } from "./test-review-run.js";
import { runVisionReviews, visionOwedSince } from "./vision-review.js";

/** What one owed review is run with on the reviews pass. */
export interface OwedReviewRunInput {
  workflow: WorkflowSnapshot;
  proof: ProofContext | undefined;
  /** The store the pass is built on (a paid answer is kept there). */
  paidStore?: TaskFlowDeps["store"] | undefined;
  /** When the pass ends (ms): the review's own start minimum, estimate gate and call deadline read it. */
  endsAt?: number | undefined;
  /** The review's own time is past: every requirement still owed is kept as a final "couldn't check", with no call. */
  giveUp?: true | undefined;
  /** Told when the review was not started for want of time. */
  onNeedsTime?: (() => void) | undefined;
}

/** One kind of owed review. */
export interface OwedReviewKind {
  /** For logs only. */
  readonly name: "picture_check" | "measure_review" | "signed_in_measure_review";
  /** The requirement ids the proof still owes this review (every row the table holds on it is among them). */
  owedOf(proof: ProofContext | undefined): readonly string[];
  /** Since when (ms) this code's review has been owed, or undefined when it was never noted. Never throws. */
  owedSince(store: TaskFlowDeps["store"], workspace: DocumentKey, input: Pick<OwedReviewRunInput, "workflow" | "proof">): Promise<number | undefined>;
  /** Asks (or, `giveUp`, ends) what is owed and keeps it. Never throws. */
  run(deps: TaskFlowDeps, task: TaskRecord, input: OwedReviewRunInput): Promise<TestReviewRunOutcome>;
}

export const PICTURE_CHECK_REVIEW: OwedReviewKind = {
  name: "picture_check",
  owedOf: (proof) => proof?.visionOwed ?? [],
  owedSince: async (store, workspace, input) => {
    const digest = input.workflow.candidate?.digest;
    return digest === undefined ? undefined : await visionOwedSince(store, workspace, digest);
  },
  run: (deps, task, input) => runVisionReviews(deps, task, input),
};

export const MEASURE_REVIEW: OwedReviewKind = {
  name: "measure_review",
  owedOf: (proof) => pageMeasureOwedOf(proof),
  owedSince: (store, workspace, input) => pageMeasureOwedSince(store, workspace, input),
  run: (deps, task, input) => runPageMeasureReviews(deps, task, input),
};

/** BVW2: the signed-in measure checks' review: the same runner, its own row and claim, the same bounds (its attempts, its own time from `owedSince`, a final `gave_up` with no call). */
export const SIGNED_IN_MEASURE_REVIEW: OwedReviewKind = {
  name: "signed_in_measure_review",
  owedOf: (proof) => signedInMeasureOwedOf(proof),
  owedSince: (store, workspace, input) => pageMeasureOwedSince(store, workspace, { ...input, family: "sm" }),
  run: (deps, task, input) => runSignedInMeasureReviews(deps, task, input),
};

/** Every owed review kind, in the order the pass asks them (after the test and kind reviews). */
export const OWED_REVIEW_KINDS: readonly OwedReviewKind[] = [MEASURE_REVIEW, SIGNED_IN_MEASURE_REVIEW, PICTURE_CHECK_REVIEW];

/** Whether the proof still owes any of them a row. */
export const anyReviewOwed = (proof: ProofContext | undefined): boolean => OWED_REVIEW_KINDS.some((kind) => kind.owedOf(proof).length > 0);

/**
 * Issue 5: the requirements the table holds on the review of Rovara's own test: the test rule reads `review_not_asked` (the merge gate's "tests" hold, `proof-summary.ts` `pendingOf`). Read from the table every surface reads
 * (`proofParts` over the proof with the kept answers and the verified file list), so a key the kept row never asked or noted is seen.
 * OP-HOLD 1225: also every requirement the proof says is still owed a review (`ProofContext.testReviewOwed`, the asker's own reading): its row can read another reason (a review that ran and failed on another check hides a check never asked),
 * and the scheduler must still see that something is owed, or the hold would be one nobody ends. A row held only because a requirement BELOW it owes a review (`reviewOwedBelow`) is none of them: no review is asked or ended for it,
 * and the review below it is in the list on its own.
 */
export const testReviewHeldOf = (workflow: WorkflowSnapshot, proof: ProofContext | undefined, read: ChangedFilesRead): string[] => {
  const owed = new Set(proof?.testReviewOwed ?? []);
  return (proofParts(workflow, proof, read)?.table.rows ?? [])
    .filter((row) => row.reviewOwedBelow !== true && (owed.has(row.claimId) || (row.ruleVerdict?.kind === "test" && row.ruleVerdict.reason === "review_not_asked")))
    .map((row) => row.claimId);
};

/** Whether the table holds any row on an owed review of any kind: a test review (`testReviewHeldOf`), a measure review or a picture check (`anyReviewOwed`). */
export const anyReviewHeld = (workflow: WorkflowSnapshot, proof: ProofContext | undefined, read: ChangedFilesRead): boolean => anyReviewOwed(proof) || testReviewHeldOf(workflow, proof, read).length > 0;

/**
 * REVIEW-LB-2318 (the residual risk of Issue 5's fix): W9's end keeps a final "couldn't check" only under the keys its asker owes (`test-review-run.ts` `owedTestChecks`). Were the asker and the table ever to disagree about the
 * check keys a held row reads, that end could not write them, and the task stayed due for good, read on every pass with no call. So, ending, every requirement the table still holds on a test review is also kept as `gave_up`
 * under each check the plan links it to (`planRuleCheckProves`: a superset of the rule's own `backedChecksOf`), for the words it has now: one `ran: false` answer is enough for the rule to read "couldn't check", never
 * "being reviewed" (`reviewVerdict`). No call is made; a key with a settled answer is left as it is; nothing is written without a readable kept row (the row's test text is kept as it is). Returns how many keys it kept.
 */
export async function endHeldTestReviews(deps: TaskFlowDeps, workspace: DocumentKey, workflow: WorkflowSnapshot, proof: ProofContext | undefined, read: ChangedFilesRead): Promise<number> {
  const digest = workflow.candidate?.digest;
  const held = testReviewHeldOf(workflow, proof, read);
  // OP-EVIDENCE-HOLD 1226: a hold made by a read that FAILED (`readsFailed`) is no row the table holds on its own: nothing is ended from it.
  if (held.length === 0 || digest === undefined || proof?.plan === undefined || proof.readsFailed === true) return 0;
  const texts = claimTextsOf(proof.plan);
  const kept = rowThatCounts(await readKeptRow(deps, workspace, digest, proofRulesOf(proof.testProof), texts), proof, workflow);
  if (kept === undefined) return 0;
  const linked = Object.entries(planRuleCheckProves(proof.plan));
  const answers = held.flatMap((claimId) => {
    const text = texts?.get(claimId);
    if (text === undefined) return [];
    const keys = linked.filter(([, claimIds]) => claimIds.includes(claimId)).map(([checkId]) => testReviewKeyForRequirement(checkId, claimId)).filter((key) => !isSettledIn(kept, key));
    return keys.map((key) => ({ key, outcome: { ran: false as const, failure: TEST_REVIEW_GAVE_UP }, attempts: kept.attempts[key] ?? 1, asked: requirementTextDigest(text) }));
  });
  if (answers.length === 0) return 0;
  await keepReview(deps, workspace, digest, { answers, testSources: [...kept.rules.testSources], ...(kept.stale === true ? { stale: true as const } : {}) });
  return answers.length;
}
