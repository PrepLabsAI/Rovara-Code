// The proof rule of typed browser assertions (BV1, section 6.3 of DEEP-DIVE-BROWSER-VERIFICATION), and the shape of the independent review it needs. Written to be read next to rung 2's rule (`pageCheckProofOf`,
// `page-checks.ts`): the same four results and, where the reason is the same, the same sentences.
//
// A requirement is Proven by measure checks only when ALL of these hold:
//   1. New code: every assertion linked to it passed on the change, recomputed from the measured reads (`judgePageMeasureSide`), at the screen size the check names.
//   2. Old code: at least one POSITIVE assertion failed on the base in the same run, recomputed the same way. A crash, a blank page, a sign-in wall, an unstable read or a band is "couldn't check", never a failure.
//   3. Canary: for EVERY linked assertion of a kind the policy asks the live canary for (witness or not), the canary caught a planted break on the change.
//   4. Review: at least `policy.review.reviewsRequired` independent reviewers (never the builder's or the planner's model call) agreed that the checks say what the requirement says, having seen the requirement, the typed checks
//      and the measured values on both sides (`pageMeasureReviewInputOf`): never page text, never pictures. One qualifying disagreement is "not proven". No review is "couldn't check". The review replaces rung 2's naming
//      word list for these kinds; no new word list is added.
//   5. Frozen: the checks are the approved plan's (the caller passes them from the plan under its digest); the run was judged under the same policy id.
// A vision model has no input here: it can never raise a verdict.
//
// The proof-table hook (`proof-table.ts`) that reads these verdicts waits for lane P3, which owns the shared verdict shape; it is not wired here.
// Browser-safe and pure.
import { z } from "zod";
import { BROWSER_EVIDENCE_NOT_RUN_WORDS } from "./browser-evidence.js";
import { PAGE_CHECK_PROOF_WORDS, type PageCheckProofResult } from "./page-checks.js";
import { LEDGER_VERDICT_WORDS, type LedgerVerdictReason } from "./proof-ledger.js";
import { judgePageMeasureSide, type PageJudgeCouldNotCheck, type PageSideJudgement } from "./page-measure-judge.js";
import type { PageMeasurePolicy, PageViewportSize } from "./page-measure-policy.js";
import { pageViewportSizeOf } from "./page-measure-policy.js";
import {
  isPositivePageMeasureKind, pageMeasureAssertionsOf, pageMeasureCheckIdOf, pageMeasureCheckPolicyIssues, type PageMeasureAssertion, type PageMeasureCheck, type PageMeasureCouldNotCheck, type PageMeasureOutcome,
  type PageMeasureRun, type PageMeasureSide,
} from "./page-measures.js";

// ---- the review (lane BV4 asks it; this is its input and its verdict)

const ClaimRef = z.string().min(1).max(60);

/** One reviewer's word on one requirement, or why there is none. `checkIds` are the checks it saw; a review counts only for exactly the checks linked to the requirement. */
export const PageMeasureReviewVerdictSchema = z.discriminatedUnion("status", [
  z.object({
    status: z.literal("reviewed"), claimId: ClaimRef, reviewerId: z.string().min(1).max(120), policyId: z.string().min(1).max(64), verdict: z.enum(["agrees", "disagrees"]),
    /** FX3 item 5: the rule (1 to 7 of the reviewer's list) a disagreeing reviewer named as failing. A small number, never the reviewer's own words; absent on an older row or when the reviewer named none that reads. */
    rule: z.number().int().min(1).max(7).optional(),
    /** BV6: a signed-in measure check's id (`sm1`) too; a review counts only for exactly the checks of the rule that reads it, so a `pm` rule never counts an `sm` review and the other way round. */
    checkIds: z.array(z.string().regex(/^(?:pm[1-9][0-9]?|sm[1-9])$/u)).min(1).max(10),
  }).strict(),
  z.object({ status: z.literal("not_asked"), claimId: ClaimRef }).strict(),
  z.object({ status: z.literal("not_set_up"), claimId: ClaimRef }).strict(),
  /**
   * BV9W: the review owed for this requirement ended with no answer: its attempts were used (`TEST_REVIEW_ATTEMPTS_MAX`, each an outage, a cap, a timeout or a reply that did not read) or its own time passed. Final: it is
   * never asked again for this code, and the requirement reads "Couldn't check" (`review_gave_up`), not "being reviewed", so Merge is no longer held on it. Written with no call.
   */
  z.object({ status: z.literal("gave_up"), claimId: ClaimRef }).strict(),
]);
export type PageMeasureReviewVerdict = z.infer<typeof PageMeasureReviewVerdictSchema>;

/** What the reviewer is sent: the requirement in the plan's words, the typed checks with their screen sizes in pixels, and the measured values of both sides. Numbers, enums and the plan's own words only. */
export interface PageMeasureReviewInput {
  schemaVersion: "page-measure-review-input/v1";
  policyId: string;
  claimId: string;
  requirement: string;
  /** `role`: the test role a signed-in measure check (BV6) is read as; absent for a signed-out check. */
  checks: Array<{ id: string; role?: string; route: string; viewport: PageViewportSize | undefined; steps: PageMeasureCheck["steps"]; expect: PageMeasureCheck["expect"] }>;
  measured: Array<{ id: string; role?: string; viewport: PageViewportSize; before: PageMeasureSide; after: PageMeasureSide; canary?: PageMeasureOutcome["canary"] }>;
}

/** The review input for one requirement, or undefined when no measure check is linked to it. */
export function pageMeasureReviewInputOf(input: { claim: { claimId: string; text: string }; checks: readonly PageMeasureCheck[]; run: PageMeasureRun | undefined; policy: PageMeasurePolicy }): PageMeasureReviewInput | undefined {
  const linked = input.checks.filter((check) => check.proves.includes(input.claim.claimId));
  if (linked.length === 0) return undefined;
  const ids = new Set(linked.map((check) => check.id));
  return {
    schemaVersion: "page-measure-review-input/v1", policyId: input.policy.id, claimId: input.claim.claimId, requirement: input.claim.text,
    checks: linked.map((check) => ({ id: check.id, route: check.route, viewport: pageViewportSizeOf(check.viewport, input.policy), steps: check.steps, expect: check.expect })),
    measured: (input.run?.outcomes ?? []).filter((outcome) => ids.has(pageMeasureCheckIdOf(outcome.id))).map((outcome) => ({ id: outcome.id, viewport: outcome.viewport, before: outcome.before, after: outcome.after, ...(outcome.canary === undefined ? {} : { canary: outcome.canary }) })),
  };
}

// ---- reasons and words

/** FX3 item 5: the reviewer's rule number (`PAGE_REVIEW_RULES` in the broker) that failed, as the reason the row is worded from. Rule 4 is the one BV-06 met: the old page did not have what the check measures. */
export const PAGE_MEASURE_REVIEW_RULE_REASONS = [
  "review_disagrees_element", "review_disagrees_comparator", "review_disagrees_screen_size", "review_disagrees_old_state", "review_disagrees_part_missing", "review_disagrees_letter_case", "review_disagrees_roles",
] as const;
/** The reason for a rule number (1 to 7); the generic "review_disagrees" for none or one that is not a rule. */
export const pageMeasureReviewReasonOf = (rule: number | undefined): "review_disagrees" | (typeof PAGE_MEASURE_REVIEW_RULE_REASONS)[number] =>
  rule !== undefined && Number.isInteger(rule) && rule >= 1 && rule <= PAGE_MEASURE_REVIEW_RULE_REASONS.length ? PAGE_MEASURE_REVIEW_RULE_REASONS[rule - 1]! : "review_disagrees";

export const PAGE_MEASURE_PROOF_REASONS = [
  "failed_before_passes_now", "candidate_failed", "candidate_not_run", "candidate_unreadable", "passes_without_change", "negative_only", "base_not_run", "base_unreadable", "needs_sign_in", "app_not_started", "no_page_to_open", "policy_mismatch", "unknown_policy_term",
  "canary_not_caught", "canary_not_run", "review_disagrees", ...PAGE_MEASURE_REVIEW_RULE_REASONS, "review_not_asked", "review_not_set_up", "review_gave_up",
  // LOC: a container locator (`{ containerOf }`) found no ONE element to measure, on either side.
  "container_anchor_ambiguous", "container_not_found",
] as const;
/** Deep check 12-20, issue 1b: a measure check no run took may carry the ledger's reason (`ledger_<reason>`, `proof-ledger.ts`), as a page check's does: "the check was not run (<why>)", never "did not run on the change". */
export type PageMeasureProofReason = (typeof PAGE_MEASURE_PROOF_REASONS)[number] | LedgerVerdictReason;

/** The fixed sentences. Reasons rung 2 also has keep rung 2's words. */
export const PAGE_MEASURE_PROOF_WORDS: Readonly<Record<PageMeasureProofReason, string>> = {
  failed_before_passes_now: "Browser check: measured failing before, passing now",
  candidate_failed: PAGE_CHECK_PROOF_WORDS.candidate_failed,
  candidate_not_run: PAGE_CHECK_PROOF_WORDS.candidate_not_run,
  // FX3 item 2: the check RAN on that side but could not read one clear result (several matches that differ, an unstable read, a value outside the bands...). Never worded as "did not run".
  candidate_unreadable: "Couldn't check: the browser check ran on the change but could not read one clear result",
  passes_without_change: PAGE_CHECK_PROOF_WORDS.passes_without_change,
  negative_only: PAGE_CHECK_PROOF_WORDS.negative_only,
  base_not_run: PAGE_CHECK_PROOF_WORDS.base_not_run,
  base_unreadable: "Couldn't check: the browser check ran on the unchanged code but could not read one clear result",
  needs_sign_in: PAGE_CHECK_PROOF_WORDS.needs_sign_in,
  app_not_started: `Couldn't check: ${BROWSER_EVIDENCE_NOT_RUN_WORDS.app_not_started}`,
  no_page_to_open: `Couldn't check: ${BROWSER_EVIDENCE_NOT_RUN_WORDS.no_page_to_open}`,
  policy_mismatch: "Couldn't check: the browser check was measured under different rules",
  unknown_policy_term: "Couldn't check: the check names a colour or a screen size Rovara does not define",
  canary_not_caught: "Not proven: the check cannot tell the difference",
  canary_not_run: "Couldn't check: Rovara could not confirm the check can tell the difference",
  review_disagrees: "Not proven: an independent review found the check does not say what the requirement says",
  // FX3 item 5: the reviewer's own rule says why. The result is the same as the generic words (Not proven); only the words are specific.
  review_disagrees_element: "Not proven: an independent review found the check looks at a different element than the requirement is about",
  review_disagrees_comparator: "Not proven: an independent review found the check does not measure what the requirement says (its property, value or relation differs)",
  review_disagrees_screen_size: "Not proven: an independent review found the check was read at a different screen size than the requirement names",
  review_disagrees_old_state: "Not proven: an independent review found the old page did not have what the check measures, so the old state was not measured",
  review_disagrees_part_missing: "Not proven: an independent review found a part of the requirement has no check",
  review_disagrees_letter_case: "Not proven: an independent review found the check does not keep letter case, which the requirement needs",
  review_disagrees_roles: "Not proven: an independent review found the checks for the roles do not line up on the same page and steps",
  review_not_asked: "Couldn't check: the browser check was not reviewed",
  review_not_set_up: "Couldn't check: the review of browser checks is not set up",
  // BV9W: the owed review ended with no answer (its attempts or its time): final, never "being reviewed" for good.
  review_gave_up: "Couldn't check: the browser check could not be reviewed",
  // LOC: never measured, so never Proven, and the words say why.
  container_anchor_ambiguous: "Couldn't check: the browser check looks for the section around one element, and more than one element matched, so it measured nothing",
  container_not_found: "Couldn't check: the browser check looks for the section around an element, and no section surrounds it, so it measured nothing",
  // Issue 1b: a planned measure check that no run took, and the ledger says why (the same words as a page check's).
  ...LEDGER_VERDICT_WORDS,
};

// ---- the rule

export interface PageMeasureProofInput {
  /** The approved plan's measure checks. */
  checks: readonly PageMeasureCheck[];
  claims: ReadonlyArray<{ claimId: string; text: string }>;
  /** The run's outcomes, or undefined when no run took them. */
  run: PageMeasureRun | undefined;
  /** Why no run took them, when the pack says so; used only when `run` is undefined. */
  notRun?: "app_not_started" | "no_page_to_open" | undefined;
  /** The reviews, or undefined when none were asked. */
  reviews: readonly PageMeasureReviewVerdict[] | undefined;
  /** The builder's and the planner's model-call ids: their word never counts as a review. */
  notReviewers: readonly string[];
  policy: PageMeasurePolicy;
}

export interface PageMeasureProofVerdict {
  claimId: string;
  result: PageCheckProofResult;
  reason: PageMeasureProofReason;
  /** The checks that carry the verdict: the witnesses for `proven`, every linked check otherwise. */
  checkIds: string[];
  /** The first "couldn't check" of a side that decided the verdict, for the card's line of measured facts. */
  detail?: PageMeasureCouldNotCheck | PageJudgeCouldNotCheck | "viewport_mismatch";
}

type Judged = { assertion: PageMeasureAssertion; before: PageSideJudgement | Mismatch; after: PageSideJudgement | Mismatch; canary: PageMeasureOutcome["canary"] };
type Mismatch = { verdict: "could_not_check"; reason: "viewport_mismatch" };
type Verdict = Omit<PageMeasureProofVerdict, "claimId" | "checkIds"> & { checkIds?: string[] };

const NOT_RUN: PageMeasureSide = { result: "could_not_check", reason: "not_run" };
const MISMATCH: Mismatch = { verdict: "could_not_check", reason: "viewport_mismatch" };
const sameSize = (left: PageViewportSize | undefined, right: PageViewportSize): boolean => left !== undefined && left.width === right.width && left.height === right.height;
const detailOf = (judgement: PageSideJudgement | Mismatch | undefined): PageMeasureProofVerdict["detail"] => (judgement !== undefined && judgement.verdict === "could_not_check" ? judgement.reason : undefined);
const withDetail = (verdict: Verdict, judgement: PageSideJudgement | Mismatch | undefined): Verdict => {
  const detail = detailOf(judgement);
  return detail === undefined ? verdict : { ...verdict, detail };
};

function judgeAssertion(assertion: PageMeasureAssertion, outcome: PageMeasureOutcome | undefined, policy: PageMeasurePolicy): Judged {
  const size = pageViewportSizeOf(assertion.viewport, policy);
  if (outcome !== undefined && !sameSize(size, outcome.viewport)) return { assertion, before: MISMATCH, after: MISMATCH, canary: undefined };
  const { expectation } = assertion;
  return { assertion, before: judgePageMeasureSide(expectation, outcome?.before ?? NOT_RUN, policy), after: judgePageMeasureSide(expectation, outcome?.after ?? NOT_RUN, policy), canary: outcome?.canary };
}

/** The side was never read (no run took it, the visit ran out of time, the app did not start, or the read is for another screen size): "did not run". Any other "couldn't check" is a check that RAN and could not read one clear result. */
const sideNotTaken = (judgement: PageSideJudgement | Mismatch): boolean =>
  judgement.verdict === "could_not_check" && (judgement.reason === "not_run" || judgement.reason === "out_of_time" || judgement.reason === "app_not_started" || judgement.reason === "viewport_mismatch");

/**
 * LOC: a container locator that found no one element to measure, on EITHER side (its anchor matched more than one shown element, or no container surrounds it). The requirement is never Proven on it, even beside another assertion
 * that failed before: the part of the requirement that check stands for was not measured. The words say which.
 */
function containerFaultOf(judged: readonly Judged[]): Verdict | undefined {
  const sides = judged.flatMap((entry) => [entry.after, entry.before]);
  const faultOf = (reason: PageMeasureCouldNotCheck): PageSideJudgement | Mismatch | undefined => sides.find((side) => side.verdict === "could_not_check" && side.reason === reason);
  const ambiguous = faultOf("anchor_ambiguous");
  if (ambiguous !== undefined) return withDetail({ result: "could_not_check", reason: "container_anchor_ambiguous" }, ambiguous);
  const missing = faultOf("no_container");
  return missing === undefined ? undefined : withDetail({ result: "could_not_check", reason: "container_not_found" }, missing);
}

/** Rule 1, on the change. Undefined when every linked assertion passed. */
function candidateVerdict(judged: readonly Judged[]): Verdict | undefined {
  const signIn = judged.find((entry) => entry.after.verdict === "could_not_check" && entry.after.reason === "needs_sign_in");
  if (signIn !== undefined) return { result: "could_not_check", reason: "needs_sign_in" };
  if (judged.some((entry) => entry.after.verdict === "fail")) return { result: "failed", reason: "candidate_failed" };
  const fault = containerFaultOf(judged);
  if (fault !== undefined) return fault;
  const unchecked = judged.find((entry) => entry.after.verdict !== "pass");
  // FX3 item 2: a side that was taken but gave no clear read is "ran, could not read", not "did not run on the change"; the result is the same, only the words are honest. A side never taken keeps "did not run" (it wins when both kinds are present).
  if (unchecked === undefined) return undefined;
  const notTaken = judged.find((entry) => entry.after.verdict !== "pass" && sideNotTaken(entry.after));
  return notTaken !== undefined ? withDetail({ result: "could_not_check", reason: "candidate_not_run" }, notTaken.after) : withDetail({ result: "could_not_check", reason: "candidate_unreadable" }, unchecked.after);
}

/** Rules 2 and 3: the positive assertions that failed on the base, once every linked assertion of a canary kind had its canary caught. */
function witnessVerdict(judged: readonly Judged[], policy: PageMeasurePolicy): Verdict | { witnesses: Judged[] } {
  const positives = judged.filter((entry) => isPositivePageMeasureKind(entry.assertion.expectation.kind));
  if (positives.length === 0) return { result: "checked_not_proven", reason: "negative_only" };
  const failedBefore = positives.filter((entry) => entry.before.verdict === "fail");
  if (failedBefore.length === 0) {
    const unchecked = positives.find((entry) => entry.before.verdict !== "pass");
    if (unchecked === undefined) return { result: "checked_not_proven", reason: "passes_without_change" };
    const notTaken = positives.find((entry) => entry.before.verdict !== "pass" && sideNotTaken(entry.before));
    return notTaken !== undefined ? withDetail({ result: "could_not_check", reason: "base_not_run" }, notTaken.before) : withDetail({ result: "could_not_check", reason: "base_unreadable" }, unchecked.before);
  }
  // The canary guards EVERY linked assertion of a kind the policy names, not only the witnesses (6.4: a check that cannot tell the difference makes the row "not proven"). Otherwise a style check whose canary was missed would ride
  // to Proven on another assertion's base failure, with the part of the requirement it stands for never really checked.
  const needsCanary = judged.filter((entry) => (policy.canaryRequiredFor as readonly string[]).includes(entry.assertion.expectation.kind));
  if (needsCanary.some((entry) => entry.canary === "not_caught")) return { result: "checked_not_proven", reason: "canary_not_caught" };
  if (needsCanary.some((entry) => entry.canary !== "caught")) return { result: "could_not_check", reason: "canary_not_run" };
  return { witnesses: failedBefore };
}

/** Rule 4: the qualifying reviews of a requirement decide. */
function reviewVerdict(claimId: string, linkedIds: readonly string[], input: PageMeasureProofInput): Verdict | undefined {
  const mine = (input.reviews ?? []).filter((review) => review.claimId === claimId);
  const wanted = [...linkedIds].sort().join(",");
  const qualifying = mine.flatMap((review) => (review.status === "reviewed" && review.policyId === input.policy.id && !input.notReviewers.includes(review.reviewerId) && [...new Set(review.checkIds)].sort().join(",") === wanted ? [review] : []));
  const disagreed = qualifying.find((review) => review.verdict === "disagrees");
  if (disagreed !== undefined) return { result: "checked_not_proven", reason: pageMeasureReviewReasonOf(disagreed.rule) };
  if (new Set(qualifying.map((review) => review.reviewerId)).size >= input.policy.review.reviewsRequired) return undefined;
  if (mine.some((review) => review.status === "not_set_up")) return { result: "could_not_check", reason: "review_not_set_up" };
  return mine.some((review) => review.status === "gave_up") ? { result: "could_not_check", reason: "review_gave_up" } : { result: "could_not_check", reason: "review_not_asked" };
}

function verdictOfClaim(claim: { claimId: string; text: string }, linked: readonly PageMeasureCheck[], input: PageMeasureProofInput): Verdict {
  if (input.run === undefined) return { result: "could_not_check", reason: input.notRun ?? "candidate_not_run" };
  if (input.run.policyId !== input.policy.id) return { result: "could_not_check", reason: "policy_mismatch" };
  if (linked.some((check) => pageMeasureCheckPolicyIssues(check, input.policy).length > 0)) return { result: "could_not_check", reason: "unknown_policy_term" };
  const outcomes = new Map(input.run.outcomes.map((outcome) => [outcome.id, outcome]));
  const judged = pageMeasureAssertionsOf(linked).map((assertion) => judgeAssertion(assertion, outcomes.get(assertion.id), input.policy));
  const candidate = candidateVerdict(judged);
  if (candidate !== undefined) return candidate;
  const found = witnessVerdict(judged, input.policy);
  if (!("witnesses" in found)) return found;
  const review = reviewVerdict(claim.claimId, linked.map((check) => check.id), input);
  if (review !== undefined) return review;
  return { result: "proven", reason: "failed_before_passes_now", checkIds: [...new Set(found.witnesses.map((entry) => pageMeasureCheckIdOf(entry.assertion.id)))] };
}

/** One verdict per claim that has at least one linked measure check, in the order of `claims`. Pure. */
export function pageMeasureProofOf(input: PageMeasureProofInput): PageMeasureProofVerdict[] {
  return input.claims.flatMap((claim) => {
    const linked = input.checks.filter((check) => check.proves.includes(claim.claimId));
    if (linked.length === 0) return [];
    const { checkIds, ...rest } = verdictOfClaim(claim, linked, input);
    return [{ claimId: claim.claimId, ...rest, checkIds: checkIds ?? linked.map((check) => check.id) }];
  });
}
