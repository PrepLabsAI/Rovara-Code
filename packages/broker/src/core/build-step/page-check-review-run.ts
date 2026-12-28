// BV (wiring item 5): the runner of the independent review of the approved plan's MEASURE checks (the call is BV4's `page-check-review.ts`). Asked ONCE per code, beside the test and kind reviews (`changed-files.ts`
// `testReviewsInPass`, which the publication and the review pass both run), and kept in its own row (`kept-page-measure-reviews.ts`), which `proofWithKeptTestRules` reads for every page that words the proof.
//
// WHICH   Only the requirements whose verdict waits on the review alone (`pageMeasureReviewInputsOf`): the measured run is kept for this code and these checks, the change passed, a positive failed on the old code, the canary
//         was caught. Every other requirement is decided without a review, so no call is paid for it. A plan with no measure check, or a code with no measure run, asks nothing.
// WHO     The checking stage's model (`checkingModelOf`) through the install's `tierReviewCall`, metered as a test review (`meterOf`: the task's `code_review` meter, then the per-head and per-task reviewer call caps). A fresh
//         call, as rule T6 asks of the test review (the build's own model may answer it); the build's or plan's own call never counts (`pageMeasureNotReviewersOf`, read by the proof). No reviewer, no meter or no model: "not set up". An outage, a cap or a timeout: "not asked" (asked again,
//         within the attempts); a reply that arrived and does not read: "gave up", final (OP-CUT 1225 F4). Both read "Couldn't check", never Proven.
// ONCE    Under a claim keyed by the code (`claimReview`, the test reviews' own), the row read again after the claim is taken. A row whose every verdict is final (reviewed, not set up, or given up) is never asked again; one with
//         a "not asked" is asked again on a later pass, at most `TEST_REVIEW_ATTEMPTS_MAX` times (an outage, a cap, a timeout, or a cut answer `cutAskOf` allows). A row asked for other measure checks or another policy is no row. Never throws.
// ENDS    BV9W (review BVW F1): an owed review always ends, so "being reviewed" (the merge gate's pending flag) always drops. It is noted as owed before any ask (`owedSince`), asked by the reviews pass (`owed-reviews.ts`, also
//         after the test reviews settle or end) within the pass's time and Batch TR's estimate gate, and once its attempts are used or its own time is past (`giveUp`) every requirement still owed is kept as `gave_up`
//         ("Couldn't check: the browser check could not be reviewed"), final, with no call.
// BVW2    The signed-in measure checks (`sm`) are reviewed by exactly this runner as a second FAMILY: their inputs are the units the signed-in measure rule reads as waiting on the review alone
//         (`signedInMeasureReviewInputsOf`, with each check's and each read's role), their row is their own (`SIGNED_IN_MEASURE_REVIEWS#`), their claim is their own, and the same owed-review bounds end them
//         (`owed-reviews.ts` `SIGNED_IN_MEASURE_REVIEW`).
import { DEFAULT_PAGE_MEASURE_POLICY, signedInMeasureReviewInputsOf, signedInUnitsOf, when, type DocumentKey, type PageMeasurePolicy, type PageMeasureReviewInput, type PageMeasureReviewVerdict, type WorkflowSnapshot } from "@agentx/contracts";
import { REVIEW_TIMEOUT_MS } from "../decisions/tier-reviewer.js";
import type { TaskFlowDeps } from "../task-flow/deps.js";
import type { TaskRecord } from "../task-flow/records.js";
import { log } from "../task-flow/support.js";
import { workspaceKeys } from "../task-flow/workspace-location.js";
import { pageMeasureReviewDigestOf, pageMeasureReviewsKey, signedInMeasureReviewsKey, readKeptPageMeasureReviews, signedInMeasureReviewDigestOf, type KeptPageMeasureReviews, type MeasureReviewFamily } from "../proof/kept-page-measure-reviews.js";
import { flatClaims, pageMeasureInputOf, planPageMeasuresOf, planSignedInMeasuresOf, signedInMeasureInputOf } from "../proof/proof-table.js";
import type { ProofContext } from "../proof/proof-section.js";
import { PAGE_REVIEW_PROMPT_DIGEST, pageCheckReviewPrompt, pageMeasureReviewInputsOf, pageReviewChunksOf, reviewPageChecks } from "./page-check-review.js";
import { checkingModelOf, tierReviewTask } from "./tier-review-calls.js";
import { TEST_REVIEW_ATTEMPTS_MAX, TEST_REVIEW_CALL_MIN_MS, TEST_REVIEW_COMMIT_MARGIN_MS, TEST_REVIEW_START_MIN_MS, claimReview, meterOf, releaseClaim, reviewCallEstimateMs, reviewCallFits, testReviewClaimKey, type TestReviewRunOutcome } from "./test-review-run.js";

/** The pseudo check id the claim on a code's measure-check review is kept under (beside the test reviews' claims). */
export const PAGE_MEASURE_REVIEW_CLAIM_ID = "page-measure-review";
/** BVW2: the same for the signed-in measure checks' review (its own claim, so the two families never wait on each other). */
export const SIGNED_IN_MEASURE_REVIEW_CLAIM_ID = "signed-in-measure-review";

export interface PageMeasureReviewRunInput {
  workflow: Pick<WorkflowSnapshot, "candidate">;
  proof: ProofContext | undefined;
  /** The store the review pass is built on: a paid answer is kept there even when the call outlasted the pass. */
  paidStore?: TaskFlowDeps["store"] | undefined;
  policy?: PageMeasurePolicy | undefined;
  /** BV9W: when the pass ends (ms): no call is started with less than `TEST_REVIEW_START_MIN_MS` left or when its estimate does not fit (Batch TR), and a call is cut at the end less the commit margin. Absent: no end known. */
  endsAt?: number | undefined;
  /** BV9W: the review's own time is past (`owed-reviews.ts`): every requirement still owed is kept as `gave_up`, final, with no call. */
  giveUp?: true | undefined;
  /** BV9W: told when the review was not started for want of time, so the reviews pass gives the task the first claim at its next start. */
  onNeedsTime?: (() => void) | undefined;
  /** BVW2: which measure checks' review: the signed-out (`pm`, the default) or the signed-in (`sm`). */
  family?: MeasureReviewFamily | undefined;
}

/** Whether a kept row answers every requirement now awaiting review for good: each has a final verdict (reviewed, not set up, or given up). BV9W: a row asked `TEST_REVIEW_ATTEMPTS_MAX` times is not settled until its owed requirements are kept as given up. */
export function pageMeasureReviewsSettled(kept: KeptPageMeasureReviews | undefined, claimIds: readonly string[]): boolean {
  if (kept === undefined) return false;
  return claimIds.every((claimId) => kept.verdicts.some((verdict) => verdict.claimId === claimId && verdict.status !== "not_asked"));
}

/**
 * BV9W: the requirements the proof holds on their measure review: exactly those the rule reads as `review_not_asked` (`pageMeasureProofOf`, with the kept reviews and the reviewer ids that never count, as every surface reads
 * them). A held row's id is always here, so the reviews pass is always owed it (`owed-reviews.ts`).
 */
export function pageMeasureOwedOf(proof: ProofContext | undefined): string[] {
  const plan = proof?.plan;
  if (plan === undefined || proof?.pageMeasureRun === undefined) return [];
  const read = pageMeasureInputOf(plan, { run: proof.pageMeasureRun, reviews: proof.pageMeasureReviews, notReviewers: proof.pageMeasureNotReviewers ?? [], policy: DEFAULT_PAGE_MEASURE_POLICY, browserNotRun: proof.browserNotRun });
  return (read.pageMeasures ?? []).filter((verdict) => verdict.reason === "review_not_asked").map((verdict) => verdict.claimId);
}

const notSetUp = (inputs: readonly PageMeasureReviewInput[]): PageMeasureReviewVerdict[] => inputs.map((reviewInput) => ({ status: "not_set_up", claimId: reviewInput.claimId }));
const gaveUp = (inputs: readonly PageMeasureReviewInput[]): PageMeasureReviewVerdict[] => inputs.map((reviewInput) => ({ status: "gave_up", claimId: reviewInput.claimId }));

/** The verdicts for these requirements: the call, or for every one the reason no call could be made (no reviewer, no meter, no model). Never throws. */
export async function pageMeasureVerdictsOf(paying: TaskFlowDeps, task: TaskRecord, inputs: readonly PageMeasureReviewInput[], candidateDigest: string, timeoutMs?: number): Promise<PageMeasureReviewVerdict[]> {
  if (paying.tierReviewCall === undefined || paying.tierReviewMeter === undefined) return notSetUp(inputs);
  const checking = await checkingModelOf(paying, task.workspaceId).catch(() => undefined);
  if (checking === undefined) return notSetUp(inputs);
  const promptChars = JSON.stringify(inputs).length;
  return reviewPageChecks({ call: paying.tierReviewCall, model: checking, inputs, meter: meterOf(paying, task, checking, candidateDigest, promptChars), ...(timeoutMs === undefined ? {} : { timeoutMs }) }).catch(() => inputs.map((reviewInput): PageMeasureReviewVerdict => ({ status: "not_asked", claimId: reviewInput.claimId })));
}

/** Asks the measure-check review owed for the task's current code and keeps the verdicts. `not_applicable`: nothing owed; `already`: settled; `waiting`: another asker holds the claim, or the pass has no time for it. Never throws. */
export function runPageMeasureReviews(deps: TaskFlowDeps, task: TaskRecord, input: PageMeasureReviewRunInput): Promise<TestReviewRunOutcome> {
  return tierReviewTask.run({ taskId: task.taskId }, () => pageMeasureReviewsOf(deps, task, input));
}

/** BVW2: asks the signed-in measure-check review owed for the task's current code (the `sm` family of this runner). The same outcomes. Never throws. */
export function runSignedInMeasureReviews(deps: TaskFlowDeps, task: TaskRecord, input: PageMeasureReviewRunInput): Promise<TestReviewRunOutcome> {
  return runPageMeasureReviews(deps, task, { ...input, family: "sm" });
}

/**
 * BVW2: the requirements the proof holds on their SIGNED-IN measure review: exactly those the signed-in measure rule reads as `review_not_asked` (with the kept `sm` reviews and the reviewer ids that never count, as every
 * surface reads them). A held row's id is always here, so the reviews pass is always owed it (`owed-reviews.ts`).
 */
export function signedInMeasureOwedOf(proof: ProofContext | undefined): string[] {
  const plan = proof?.plan;
  if (plan === undefined || proof?.signedInMeasureRows === undefined) return [];
  const read = signedInMeasureInputOf(plan, { rows: proof.signedInMeasureRows, reviews: proof.signedInMeasureReviews, notReviewers: proof.pageMeasureNotReviewers ?? [], policy: DEFAULT_PAGE_MEASURE_POLICY });
  return (read.signedInMeasures ?? []).filter((verdict) => verdict.reason === "review_not_asked").map((verdict) => verdict.claimId);
}

type OwedAsk = { candidateDigest: string; at: { candidateDigest: string; measuresDigest: string; policyId: string; promptDigest: string }; inputs: PageMeasureReviewInput[] };

/** The inputs awaiting the review of one family: the signed-out rule's over the measure run, or the signed-in rule's over the runner's rows (units counted after the plan's signed-in page units). */
function familyInputsOf(family: MeasureReviewFamily, input: PageMeasureReviewRunInput, plan: NonNullable<ProofContext["plan"]>, policy: PageMeasurePolicy): PageMeasureReviewInput[] {
  const claims = flatClaims(plan.claims).map((claim) => ({ claimId: claim.id, text: claim.text }));
  if (family === "sm") {
    const rows = input.proof?.signedInMeasureRows;
    return rows === undefined ? [] : signedInMeasureReviewInputsOf({ checks: planSignedInMeasuresOf(plan), claims, pageUnits: signedInUnitsOf(plan.signedInChecks, claims).length, rows, policy });
  }
  const run = input.proof?.pageMeasureRun;
  return run === undefined ? [] : pageMeasureReviewInputsOf({ checks: planPageMeasuresOf(plan), claims, run, policy });
}

/** What the measure review of a plan is asked for: the requirements awaiting it, with the digest and policy its kept row is bound to. Undefined: nothing to ask. */
function owedAsk(input: PageMeasureReviewRunInput): OwedAsk | undefined {
  const candidateDigest = input.workflow.candidate?.digest;
  const plan = input.proof?.plan;
  if (candidateDigest === undefined || plan === undefined) return undefined;
  const family = input.family ?? "pm";
  const policy = input.policy ?? DEFAULT_PAGE_MEASURE_POLICY;
  const measuresDigest = family === "sm" ? signedInMeasureReviewDigestOf(plan) : pageMeasureReviewDigestOf(plan);
  const inputs = familyInputsOf(family, input, plan, policy);
  return measuresDigest === undefined || inputs.length === 0 ? undefined : { candidateDigest, at: { candidateDigest, measuresDigest, policyId: policy.id, promptDigest: PAGE_REVIEW_PROMPT_DIGEST }, inputs };
}

/** The kept row of a family, as written (each under its own key, with its own entity type). */
function keptRowItem(family: MeasureReviewFamily, workspace: DocumentKey, candidateDigest: string, rest: Record<string, unknown>): Record<string, unknown> {
  return family === "sm"
    ? { ...signedInMeasureReviewsKey(workspace, candidateDigest), ...rest, entityType: "SIGNED_IN_MEASURE_REVIEWS" }
    : { ...pageMeasureReviewsKey(workspace, candidateDigest), ...rest, entityType: "PAGE_MEASURE_REVIEWS" };
}

/** BV9W: since when (ms) the measure review of this code, these checks and words and this policy has been owed (its kept row's `owedSince`), or undefined when none is kept yet. Never throws. */
export async function pageMeasureOwedSince(store: TaskFlowDeps["store"], workspace: DocumentKey, input: Pick<PageMeasureReviewRunInput, "workflow" | "proof" | "policy" | "family">): Promise<number | undefined> {
  const ask = owedAsk(input);
  if (ask === undefined) return undefined;
  const since = (await readKeptPageMeasureReviews({ store }, workspace, ask.at, input.family ?? "pm"))?.owedSince;
  const ms = since === undefined ? Number.NaN : Date.parse(since);
  return Number.isNaN(ms) ? undefined : ms;
}

const nowOf = (deps: Pick<TaskFlowDeps, "now">): number => (deps.now?.() ?? new Date()).getTime();

/** BV9W: the call's time: the pass's time left less the commit margin (never more than `REVIEW_TIMEOUT_MS`), or undefined when it cannot be started now (too little left, or the estimate of its largest call does not fit). */
function callTimeOf(deps: Pick<TaskFlowDeps, "now">, endsAt: number | undefined, owed: readonly PageMeasureReviewInput[]): { timeoutMs?: number } | undefined {
  if (endsAt === undefined) return {};
  const now = nowOf(deps);
  const left = endsAt - now;
  const estimate = Math.max(0, ...pageReviewChunksOf(owed).map((chunk) => reviewCallEstimateMs(Buffer.byteLength(pageCheckReviewPrompt(chunk, "x".repeat(36))))));
  const timeoutMs = Math.min(REVIEW_TIMEOUT_MS, left - TEST_REVIEW_COMMIT_MARGIN_MS);
  return left < TEST_REVIEW_START_MIN_MS || timeoutMs < TEST_REVIEW_CALL_MIN_MS || !reviewCallFits(endsAt, now, estimate) ? undefined : { timeoutMs };
}

/** BV9W: notes the review as owed before any ask (a row with no verdict, its `owedSince` now), so its own time runs even when no pass ever has the time to ask it. A row kept for these checks and words is left as it is. */
async function noteOwed(paying: TaskFlowDeps, workspace: DocumentKey, at: { candidateDigest: string; measuresDigest: string; policyId: string; promptDigest: string }, family: MeasureReviewFamily): Promise<void> {
  if (await readKeptPageMeasureReviews(paying, workspace, at, family) !== undefined) return;
  await paying.store.put({
    item: keptRowItem(family, workspace, at.candidateDigest, { ...at, attempts: 0, verdicts: [], owedSince: new Date(nowOf(paying)).toISOString(), reviewedAt: new Date(nowOf(paying)).toISOString() }) as never,
    condition: when.or(when.absent(), when.not(when.eq("measuresDigest", at.measuresDigest)), when.not(when.eq("policyId", at.policyId)), when.and(when.exists("promptDigest"), when.not(when.eq("promptDigest", at.promptDigest)))),
  }).catch(() => undefined);
}

async function pageMeasureReviewsOf(deps: TaskFlowDeps, task: TaskRecord, input: PageMeasureReviewRunInput): Promise<TestReviewRunOutcome> {
  const ask = owedAsk(input);
  if (ask === undefined) return "not_applicable";
  const { candidateDigest, at, inputs } = ask;
  const family = input.family ?? "pm";
  const claimIds = inputs.map((reviewInput) => reviewInput.claimId);
  const paying: TaskFlowDeps = input.paidStore === undefined ? deps : { ...deps, store: input.paidStore };
  try {
    const location = await workspaceKeys(paying, task.workspaceId);
    if (pageMeasureReviewsSettled(await readKeptPageMeasureReviews(paying, location.workspaceKey, at, family), claimIds)) return "already";
    await noteOwed(paying, location.workspaceKey, at, family);
    const claim = testReviewClaimKey(location.workspaceKey, candidateDigest, family === "sm" ? SIGNED_IN_MEASURE_REVIEW_CLAIM_ID : PAGE_MEASURE_REVIEW_CLAIM_ID);
    const token = await claimReview(paying, claim, task.taskId);
    if (token === undefined) return "waiting";
    try {
      return await askUnderClaim(paying, task, { input, location: location.workspaceKey, at, inputs, claimIds });
    } finally {
      await releaseClaim(paying, claim, token);
    }
  } catch (error) {
    log(deps, { event: "page_measure_review.not_kept", taskId: task.taskId, family, error: error instanceof Error ? error.name : "unknown" });
    return "unavailable";
  }
}

/** Under the claim: the row read again, the owed requirements asked (or, their attempts used or their time past, kept as given up with no call), and every final verdict an earlier ask kept carried over. */
async function askUnderClaim(paying: TaskFlowDeps, task: TaskRecord, ask: { input: PageMeasureReviewRunInput; location: DocumentKey; at: { candidateDigest: string; measuresDigest: string; policyId: string; promptDigest: string }; inputs: readonly PageMeasureReviewInput[]; claimIds: readonly string[] }): Promise<TestReviewRunOutcome> {
  const { input, at } = ask;
  const family = input.family ?? "pm";
  const fresh = await readKeptPageMeasureReviews(paying, ask.location, at, family);
  if (pageMeasureReviewsSettled(fresh, ask.claimIds)) return "already";
  // BVW review F4: only the requirements still owed an answer are asked again; a final verdict an earlier ask kept (reviewed, not set up, given up) stays as it was, never paid for twice nor lost to a later outage.
  const kept = (fresh?.verdicts ?? []).filter((verdict) => verdict.status !== "not_asked" && ask.claimIds.includes(verdict.claimId));
  const owed = ask.inputs.filter((reviewInput) => !kept.some((verdict) => verdict.claimId === reviewInput.claimId));
  const attempts = fresh?.attempts ?? 0;
  // BV9W: the end of an owed review (its attempts used, or its own time past): final, with no call.
  const ending = input.giveUp === true || attempts >= TEST_REVIEW_ATTEMPTS_MAX;
  const time = ending ? {} : callTimeOf(paying, input.endsAt, owed);
  if (time === undefined) { input.onNeedsTime?.(); log(paying, { event: "page_measure_review.waiting", taskId: task.taskId, family, owed: owed.length }); return "waiting"; }
  const asked = ending ? gaveUp(owed) : await pageMeasureVerdictsOf(paying, task, owed, at.candidateDigest, time.timeoutMs);
  const now = new Date(nowOf(paying)).toISOString();
  // The prompt is stamped on a row whose every verdict this prompt asked. A row an earlier build wrote (no digest) that keeps verdicts of its own stays as it was: stamping it would make verdicts the earlier prompt asked read as this one's.
  const { promptDigest, ...atRest } = at;
  const stamped = kept.length === 0 || fresh?.promptDigest !== undefined ? { promptDigest } : {};
  await paying.store.put({ item: keptRowItem(family, ask.location, at.candidateDigest, {
    ...atRest, ...stamped, attempts: ending ? attempts : attempts + 1, verdicts: JSON.parse(JSON.stringify([...kept, ...asked])) as unknown, owedSince: fresh?.owedSince ?? now, reviewedAt: now,
  }) as never });
  return "reviewed";
}
