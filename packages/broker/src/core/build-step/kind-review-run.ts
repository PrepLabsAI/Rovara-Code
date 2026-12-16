// The kind review's runner (Batch P, lane P3; the call is `kind-review.ts`). Asked ONCE per candidate, beside the test reviews (`changed-files.ts` `testReviewsInPass`, which the publication and the merge sweep both run), and kept
// in the test reviews' own row under `kindReviewKeyFor(claimId)`, so every read of the proof (`proofWithKeptTestRules`) already carries it and the sweep's "settled" reading already counts it.
//
// WHICH   Every requirement the planner tagged `detail` or `file-text` with no settled kind answer under its key for its current words (`requirementTextDigest`). A plan with none asks nothing.
// WHO     The checking stage's model (`checkingModelOf`), through the install's `tierReviewCall`, metered and counted exactly as a test review (`meterOf`: the task's meter, then the per-head and per-task reviewer call caps). No meter,
//         no review.
// ONCE    Under a claim (`claimReview`) keyed by the code and the pseudo check id, the row read again after the claim is taken, the owed keys noted before the call (`noteOwed`), and every answer written by its own key (`keepReview`).
//         A paid answer (or a failure that is final) is never asked again; an unpaid one is asked on a later pass, at most `TEST_REVIEW_ATTEMPTS_MAX` times. Never throws.
import { isTestPath, type PlanClaim } from "@agentx/contracts";
import { workspaceKeys } from "../task-flow/workspace-location.js";
import type { TaskFlowDeps } from "../task-flow/deps.js";
import type { TaskRecord } from "../task-flow/records.js";
import { log } from "../task-flow/support.js";
import { KIND_REVIEW_CHECK_ID, kindReviewKeyFor } from "../proof/row-kind.js";
import { REVIEW_PATCH_MAX_CHARS } from "../decisions/tier-reviewer.js";
import { checkingModelOf, tierReviewTask } from "./tier-review-calls.js";
import { KIND_REVIEWED_TAGS, reviewKinds, type KindReviewedRequirement } from "./kind-review.js";
import type { TestReviewAnswers } from "./test-review.js";
import {
  TEST_REVIEW_START_MIN_MS, addedTextOf, claimReview, claimTextsOf, clearStaleRow, isSettledIn, keepReview, meterOf, noteOwed, proofRulesOf, readKeptRow, releaseClaim, requirementTextDigest, testReviewClaimKey, testSourcesOf,
  type TestReviewRunInput, type TestReviewRunOutcome,
} from "./test-review-run.js";

/** The most characters of one file's added text shown to the kind reviewer. All of them together are bounded by `REVIEW_PATCH_MAX_CHARS`. */
const ADDED_FILE_MAX_CHARS = 20_000;

/** The requirements a plan owes a kind review: those tagged detail or file-text, each with the words of the requirement it is part of. */
export function kindReviewRequirementsOf(claims: readonly PlanClaim[], parentText?: string): KindReviewedRequirement[] {
  return claims.flatMap((claim) => [
    ...(claim.kind !== undefined && KIND_REVIEWED_TAGS.has(claim.kind) && claim.text.trim() !== "" ? [{ id: claim.id, text: claim.text, plannedKind: claim.kind, ...(parentText === undefined ? {} : { parentText }) }] : []),
    ...kindReviewRequirementsOf(claim.children ?? [], claim.text),
  ]);
}

/** The lines the change added to its non-test files, each headed `--- <path>`, bounded (a file's text is cut, never left out silently: the cut shows as the end of its text). */
export function addedNonTestTextOf(files: TestReviewRunInput["files"]): string {
  const parts: string[] = [];
  let total = 0;
  for (const file of files) {
    if (isTestPath(file.path) || file.status === "removed") continue;
    const added = addedTextOf(file.patch ?? "").slice(0, ADDED_FILE_MAX_CHARS);
    if (added.trim() === "") continue;
    const part = `--- ${file.path}\n${added}`;
    if (total + part.length > REVIEW_PATCH_MAX_CHARS) break;
    total += part.length;
    parts.push(part);
  }
  return parts.join("\n");
}

/** Asks the kind review owed for the task's current code and keeps the answers. `not_applicable`: nothing owed (no tagged detail or file-text row); `already`: every one settled. Never throws. */
export function runKindReviews(deps: TaskFlowDeps, task: TaskRecord, input: TestReviewRunInput): Promise<TestReviewRunOutcome> {
  return tierReviewTask.run({ taskId: task.taskId }, () => kindReviewsOf(deps, task, input));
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
    if (input.endsAt !== undefined && input.endsAt - (deps.now?.() ?? new Date()).getTime() < TEST_REVIEW_START_MIN_MS) return "waiting";
    const paying: TaskFlowDeps = input.paidStore === undefined ? deps : { ...deps, store: input.paidStore };
    const testSources = testSourcesOf(input.files);
    // A row kept under older rules is cleared first (only while it is still older: the call is a condition write), as the test reviews do before they note what they owe.
    if (kept?.stale === true) await clearStaleRow(paying, location.workspaceKey, digest);
    await noteOwed(paying, location.workspaceKey, digest, testSources, owed.map((requirement) => kindReviewKeyFor(requirement.id)));
    const claim = testReviewClaimKey(location.workspaceKey, digest, KIND_REVIEW_CHECK_ID);
    const token = await claimReview(paying, claim, task.taskId);
    if (token === undefined) return "waiting";
    try {
      const fresh = await readKeptRow(paying, location.workspaceKey, digest, proofRulesOf(proof.testProof), texts);
      const asking = owed.filter((requirement) => fresh === undefined || !isSettledIn(fresh, kindReviewKeyFor(requirement.id)));
      if (asking.length === 0) return "already";
      const checking = await checkingModelOf(deps, task.workspaceId).catch(() => undefined);
      const call = deps.tierReviewCall;
      const addedText = addedNonTestTextOf(input.files);
      const stopped = call === undefined ? "no_reviewer" : deps.tierReviewMeter === undefined ? "no_meter" : checking === undefined ? "no_model" : undefined;
      const answers: TestReviewAnswers = stopped !== undefined || call === undefined || checking === undefined
        ? Object.fromEntries(asking.map((requirement) => [requirement.id, { ran: false as const, failure: stopped ?? "no_reviewer" }]))
        : await reviewKinds({ call, model: checking, requirements: asking, addedText, meter: meterOf(paying, task, checking, digest, addedText.length) })
          .catch((): TestReviewAnswers => Object.fromEntries(asking.map((requirement) => [requirement.id, { ran: false as const, failure: "review_error" }])));
      await keepReview(paying, location.workspaceKey, digest, {
        answers: asking.map((requirement) => {
          const key = kindReviewKeyFor(requirement.id);
          return { key, outcome: answers[requirement.id] ?? { ran: false, failure: "not_answered" }, attempts: (fresh?.attempts[key] ?? 0) + 1, asked: requirementTextDigest(requirement.text) };
        }),
        testSources,
      });
      return "reviewed";
    } finally {
      await releaseClaim(paying, claim, token);
    }
  } catch (error) {
    log(deps, { event: "kind_review.not_kept", taskId: task.taskId, error: error instanceof Error ? error.name : "unknown" });
    return error instanceof Error && error.name === "PassBudgetExhausted" ? "waiting" : "unavailable";
  }
}
