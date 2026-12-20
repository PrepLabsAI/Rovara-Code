// BV6 (DEEP-DIVE-BROWSER-VERIFICATION section 8, "steps and signed-in"): signed-in MEASURE checks. A signed-in measure check (`SignedInMeasureCheck`, signed-in-plan.ts, ids `sm1`...) is a measure check (`page-measures.ts`) read
// as one test role: typed steps after the sign-in (click, fill, press, hover, focus), then the reads, including the `state` and `focusTrap` kinds, at the screen size it names. This module is the contract between the signed-in step
// program (which reads them, `signed-in-step.ts`) and the proof: the assertion shape the step takes, the sides it gives back, the units a plan's checks make, and the proof rule.
//
// A requirement is Proven by a signed-in measure unit only when ALL of these hold (rung 3's rule, `signedInProofOf`, with BV1's measured judgement in place of a visible/hidden verdict):
//   1. Shape: two to four roles; each role one to `SIGNED_IN_ROLE_POSITIVES_MAX` positive expectations and exactly one `hidden`.
//   2. Both sides: the app was ready, nothing tried to leave the run, every role signed in, and the run was measured under this policy. A failed sign-in on the base is "couldn't check", never a failed positive.
//   3. New code: every assertion of every role passed, recomputed from the measured reads (`judgePageMeasureSide`) at the screen size its check names.
//   4. Old code: at least one POSITIVE assertion failed on the base, recomputed the same way. A crash, a blank page, a sign-in wall, a step that could not be taken, an unstable read or a band is "couldn't check".
//   5. Canary: every assertion of a kind the policy asks the live canary for had it caught on the change.
//   6. Contrast: a witness of rule 4 is about the element another role's `hidden` says that role does not see ("the admin sees it, the member does not"), read on the same route after the same steps.
//   7. Review: BV1's independent review (lane BV4 asks it) agreed, for exactly the unit's checks, under this policy, from a reviewer that is not the builder or the planner. It replaces rung 3's naming word list for these kinds.
// A vision model has no input here. Wiring this into the plan document, the dispatch and the proof table is a later lane (the proof-table hook belongs to BV4); until then nothing reads it, so it cannot carry a proof.
// Browser-safe and pure.
import { z } from "zod";
import { isBrowserEvidenceRoute } from "./browser-evidence.js";
import { judgePageMeasureSide, type PageSideJudgement } from "./page-measure-judge.js";
import { PageViewportSizeSchema, pageViewportSizeOf, type PageMeasurePolicy, type PageViewportSize } from "./page-measure-policy.js";
import { PAGE_MEASURE_PROOF_WORDS, type PageMeasureReviewInput, type PageMeasureReviewVerdict } from "./page-measure-proof.js";
import {
  PAGE_MEASURE_CANARY_RESULTS, PAGE_MEASURE_STEPS_MAX, PageMeasureExpectationSchema, PageMeasureSideSchema, PageMeasureStepSchema, PageViewportRefSchema, isPositivePageMeasureKind, pageMeasureCheckPolicyIssues,
  type PageMeasureExpectation, type PageMeasureLocator, type PageMeasureSide,
} from "./page-measures.js";
import { SIGNED_IN_ROLE_POSITIVES_MAX, SIGNED_IN_ROLES_MAX, SIGNED_IN_WORDS } from "./signed-in-check.js";
import type { SignedInMeasureCheck } from "./signed-in-plan.js";

/** The worker feature that says its signed-in step program reads measure checks after the sign-in. The planner is asked for signed-in measure checks only for a worker that lists it (an older step refuses the plan's field). */
export const SIGNED_IN_MEASURES_FEATURE = "task.signedInMeasures.v1" as const;

/** The id of one assertion of a signed-in measure check: `sm1.1`, `sm2.3`. */
export const SIGNED_IN_MEASURE_ASSERTION_ID = /^sm[1-9]\.[1-9]$/u;
/** Most measure assertions one role's step reads. */
export const SIGNED_IN_STEP_MEASURES_MAX = 10;

const PLAIN_ID = /^[a-z][a-z0-9-]{0,39}$/u;

/** One assertion as the step program takes it: a signed-in measure check's expectation with its own id, its page, its screen size and its check's steps (the steps run AFTER the sign-in, before the reads). */
export const SignedInMeasureAssertionSchema = z.object({
  id: z.string().regex(SIGNED_IN_MEASURE_ASSERTION_ID),
  route: z.string().refine(isBrowserEvidenceRoute, "a path on the app's own origin"),
  viewport: PageViewportRefSchema.optional(),
  steps: z.array(PageMeasureStepSchema).max(PAGE_MEASURE_STEPS_MAX),
  expectation: PageMeasureExpectationSchema,
}).strict();
export type SignedInMeasureAssertion = Readonly<{ id: string; route: string; viewport: z.infer<typeof PageViewportRefSchema> | undefined; steps: z.infer<typeof PageMeasureStepSchema>[]; expectation: PageMeasureExpectation }>;
/** A role's assertion, with the role. */
export type SignedInRoleMeasureAssertion = SignedInMeasureAssertion & Readonly<{ role: string; checkId: string }>;

/** The assertions of a plan's signed-in measure checks, flat, each with its own id (`sm1.2`) and its role. */
export function signedInMeasureAssertionsOf(checks: readonly SignedInMeasureCheck[]): SignedInRoleMeasureAssertion[] {
  return checks.flatMap((check) => check.expect.map((expectation, index) => ({ id: `${check.id}.${String(index + 1)}`, checkId: check.id, role: check.role, route: check.route, viewport: check.viewport, steps: check.steps ?? [], expectation })));
}

// ---- the sides (what the step program measured, per role: numbers, booleans and enums; never page text)

/** One assertion on one side as one role, at the screen size it was read at. The canary is the change's side only. */
export const SignedInMeasureReadSchema = z.object({ viewport: PageViewportSizeSchema, side: PageMeasureSideSchema, canary: z.enum(PAGE_MEASURE_CANARY_RESULTS).optional() }).strict();
export type SignedInMeasureRead = z.infer<typeof SignedInMeasureReadSchema>;
const RoleMeasureSideSchema = z.object({ signIn: z.enum(["ok", "failed"]), measures: z.record(z.string().regex(SIGNED_IN_MEASURE_ASSERTION_ID), SignedInMeasureReadSchema) }).strict();
/** One side (base or candidate) of a signed-in measure run: the app, each role's sign-in and reads, the policy the step measured under, and the attempted connections out. */
export const SignedInMeasureSideSchema = z.object({
  app: z.enum(["ready", "app_did_not_start", "time_limit"]),
  policyId: z.string().min(1).max(64).optional(),
  roles: z.record(z.string().regex(PLAIN_ID), RoleMeasureSideSchema),
  egressAttempts: z.number().int().min(0).max(1_000_000),
}).strict();
export type SignedInMeasureSide = z.infer<typeof SignedInMeasureSideSchema>;

// ---- units

export type SignedInMeasureUnit = Readonly<{ claimId: string; claimText: string; roles: string[]; assertions: SignedInRoleMeasureAssertion[]; checkIds: string[] }>;

/** The unit of one requirement, or undefined when its checks are not the shape the rule needs (two to four roles; per role one to four positives and exactly one `hidden`). */
function measureUnitOf(claim: { claimId: string; text: string }, linked: readonly SignedInMeasureCheck[]): SignedInMeasureUnit | undefined {
  const assertions = signedInMeasureAssertionsOf(linked);
  const roles = [...new Set(linked.map((check) => check.role))];
  if (roles.length < 2 || roles.length > SIGNED_IN_ROLES_MAX) return undefined;
  for (const role of roles) {
    const mine = assertions.filter((assertion) => assertion.role === role);
    const positives = mine.filter((assertion) => isPositivePageMeasureKind(assertion.expectation.kind)).length;
    if (positives < 1 || positives > SIGNED_IN_ROLE_POSITIVES_MAX || mine.length - positives !== 1) return undefined;
  }
  return { claimId: claim.claimId, claimText: claim.text, roles, assertions, checkIds: linked.map((check) => check.id) };
}

export type SignedInMeasureUnitEntry = Readonly<{ claimId: string; claimText: string; unit: SignedInMeasureUnit | undefined }>;

/** One entry per requirement a signed-in measure check is linked to, in the order of `claims`. */
export function signedInMeasureUnitsOf(checks: readonly SignedInMeasureCheck[] | undefined, claims: ReadonlyArray<{ claimId: string; text: string }>): SignedInMeasureUnitEntry[] {
  const held = checks ?? [];
  return claims.flatMap((claim) => {
    const linked = held.filter((check) => check.proves.includes(claim.claimId));
    return linked.length === 0 ? [] : [{ claimId: claim.claimId, claimText: claim.text, unit: measureUnitOf(claim, linked) }];
  });
}

// ---- contrast: what element an expectation is about

/** The element an expectation is about, when it has one (a `fits` check and `urlIs` are about the page; `axeRulePasses` about a region at most). */
export function measureSubjectOf(expectation: PageMeasureExpectation): PageMeasureLocator | undefined {
  switch (expectation.kind) {
    case "visible": case "hidden": case "text": case "style": case "layout": return expectation.by;
    case "state": return "by" in expectation.test ? expectation.test.by : undefined;
    case "accessible": return "by" in expectation.test ? expectation.test.by : undefined;
    case "focusTrap": return expectation.dialog;
    case "fits": return undefined;
  }
}
const locatorKey = (by: PageMeasureLocator): string => ("role" in by ? `role:${by.role}:${by.name}` : `text:${by.text}`).replace(/\s+/gu, " ").trim().toLowerCase();

// ---- the rule

export const SIGNED_IN_MEASURE_REASONS = [
  "proven", "check_shape", "app_did_not_start", "egress_attempted", "sign_in_failed", "policy_mismatch", "unknown_policy_term", "assertion_not_run", "candidate_fails", "passes_without_the_change", "canary_not_caught", "canary_not_run",
  "no_role_contrast", "review_disagrees", "review_not_asked", "review_not_set_up", "review_gave_up",
] as const;
export type SignedInMeasureReason = (typeof SIGNED_IN_MEASURE_REASONS)[number];
export type SignedInMeasureStatus = "proven" | "not_proven" | "couldnt_check";

/** The fixed sentences: rung 3's where the reason is rung 3's, BV1's where it is a measure rule's. No page text, account or value of the run is in one. */
export const SIGNED_IN_MEASURE_WORDS: Readonly<Record<SignedInMeasureReason, string>> = Object.freeze({
  proven: "Proven · Browser check as a test admin and a test member: measured failing before, passing now. Signed in with accounts Rovara made in its own sandbox. Not your live site.",
  check_shape: "Couldn't check: a signed-in measured check needs two to four roles, each with one to four things it measures and one thing it must not see.",
  app_did_not_start: SIGNED_IN_WORDS.app_did_not_start,
  egress_attempted: SIGNED_IN_WORDS.egress_attempted,
  sign_in_failed: SIGNED_IN_WORDS.sign_in_failed,
  policy_mismatch: PAGE_MEASURE_PROOF_WORDS.policy_mismatch,
  unknown_policy_term: PAGE_MEASURE_PROOF_WORDS.unknown_policy_term,
  assertion_not_run: "Couldn't check: a signed-in measurement could not be read on one side.",
  candidate_fails: SIGNED_IN_WORDS.candidate_fails,
  passes_without_the_change: SIGNED_IN_WORDS.passes_without_the_change,
  canary_not_caught: PAGE_MEASURE_PROOF_WORDS.canary_not_caught,
  canary_not_run: PAGE_MEASURE_PROOF_WORDS.canary_not_run,
  no_role_contrast: SIGNED_IN_WORDS.no_role_contrast,
  review_disagrees: PAGE_MEASURE_PROOF_WORDS.review_disagrees,
  review_not_asked: PAGE_MEASURE_PROOF_WORDS.review_not_asked,
  review_not_set_up: PAGE_MEASURE_PROOF_WORDS.review_not_set_up,
  review_gave_up: PAGE_MEASURE_PROOF_WORDS.review_gave_up,
});

export type SignedInMeasureProof = Readonly<{ status: SignedInMeasureStatus; reason: SignedInMeasureReason; sentence: string; /** The checks of the witnesses, for a proven result. */ checkIds?: string[] }>;
const verdict = (status: SignedInMeasureStatus, reason: SignedInMeasureReason): SignedInMeasureProof => ({ status, reason, sentence: SIGNED_IN_MEASURE_WORDS[reason] });

export type SignedInMeasureProofInput = Readonly<{
  /** The unit of the approved plan's frozen checks, or undefined when they are not the shape the rule needs. */
  unit: SignedInMeasureUnit | undefined;
  /** The plan's checks the unit was made of (for the policy's terms: a colour word or a screen-size name it does not define). */
  checks: readonly SignedInMeasureCheck[];
  base: SignedInMeasureSide;
  candidate: SignedInMeasureSide;
  reviews: readonly PageMeasureReviewVerdict[] | undefined;
  /** The builder's and the planner's model-call ids: their word never counts as a review. */
  notReviewers: readonly string[];
  policy: PageMeasurePolicy;
}>;

type Judged = { assertion: SignedInRoleMeasureAssertion; before: PageSideJudgement | { verdict: "could_not_check" }; after: PageSideJudgement | { verdict: "could_not_check" }; canary: SignedInMeasureRead["canary"] };
const NOT_RUN: PageMeasureSide = { result: "could_not_check", reason: "not_run" };
const sameSize = (left: PageViewportSize | undefined, right: PageViewportSize): boolean => left !== undefined && left.width === right.width && left.height === right.height;

/** One side of one assertion, judged from its reads at the screen size its check names. A read at another size, or none, is "couldn't check". */
function judgeSide(assertion: SignedInRoleMeasureAssertion, side: SignedInMeasureSide, policy: PageMeasurePolicy): { judgement: Judged["before"]; canary: SignedInMeasureRead["canary"] } {
  const read = side.roles[assertion.role]?.measures[assertion.id];
  if (read === undefined) return { judgement: judgePageMeasureSide(assertion.expectation, NOT_RUN, policy), canary: undefined };
  if (!sameSize(pageViewportSizeOf(assertion.viewport, policy), read.viewport)) return { judgement: { verdict: "could_not_check" }, canary: undefined };
  return { judgement: judgePageMeasureSide(assertion.expectation, read.side, policy), canary: read.canary };
}

/** Rule 2: what keeps either side from being judged at all. */
function sidesVerdict(input: SignedInMeasureProofInput, unit: SignedInMeasureUnit): SignedInMeasureProof | undefined {
  const sides = [input.base, input.candidate];
  if (sides.some((side) => side.app !== "ready")) return verdict("couldnt_check", "app_did_not_start");
  if (sides.some((side) => side.egressAttempts > 0)) return verdict("couldnt_check", "egress_attempted");
  if (sides.some((side) => unit.roles.some((role) => side.roles[role]?.signIn !== "ok"))) return verdict("couldnt_check", "sign_in_failed");
  if (sides.some((side) => side.policyId !== input.policy.id)) return verdict("couldnt_check", "policy_mismatch");
  if (input.checks.some((check) => unit.checkIds.includes(check.id) && pageMeasureCheckPolicyIssues({ ...check, id: "pm1" }, input.policy).length > 0)) return verdict("couldnt_check", "unknown_policy_term");
  return undefined;
}

/** Rules 3 to 5: the witnesses (positives that failed on the base), once the change passed everywhere and every canary kind was caught. */
function witnessesOf(judged: readonly Judged[], policy: PageMeasurePolicy): SignedInMeasureProof | Judged[] {
  if (judged.some((entry) => entry.after.verdict === "fail")) return verdict("not_proven", "candidate_fails");
  if (judged.some((entry) => entry.after.verdict !== "pass")) return verdict("couldnt_check", "assertion_not_run");
  const positives = judged.filter((entry) => isPositivePageMeasureKind(entry.assertion.expectation.kind));
  const witnesses = positives.filter((entry) => entry.before.verdict === "fail");
  if (witnesses.length === 0) return positives.some((entry) => entry.before.verdict !== "pass") ? verdict("couldnt_check", "assertion_not_run") : verdict("not_proven", "passes_without_the_change");
  // Every assertion of a canary kind, witness or not (BV1's rule): a check that cannot tell the difference makes the requirement "not proven".
  const needsCanary = judged.filter((entry) => (policy.canaryRequiredFor as readonly string[]).includes(entry.assertion.expectation.kind));
  if (needsCanary.some((entry) => entry.canary === "not_caught")) return verdict("not_proven", "canary_not_caught");
  if (needsCanary.some((entry) => entry.canary !== "caught")) return verdict("couldnt_check", "canary_not_run");
  return witnesses;
}

/** The same page reached the same way: the route and the typed steps. */
const sameWay = (left: SignedInRoleMeasureAssertion, right: SignedInRoleMeasureAssertion): boolean => left.route === right.route && JSON.stringify(left.steps) === JSON.stringify(right.steps);

/**
 * Rule 6: the witnesses another role's `hidden` contrasts ("the admin sees it, the member does not"). The `hidden` must be read on the same route after the same steps as the witness: a dialog the admin opened by a click is
 * hidden for every role that never clicked, so a `hidden` read without the click says nothing about the member. A member who cannot take the step (its target is not there for them) reads `absent`, a pass for `hidden`.
 */
function contrasted(witnesses: readonly Judged[], unit: SignedInMeasureUnit): Judged[] {
  return witnesses.filter((entry) => {
    const subject = measureSubjectOf(entry.assertion.expectation);
    if (subject === undefined) return false;
    return unit.assertions.some((other) => other.role !== entry.assertion.role && other.expectation.kind === "hidden" && locatorKey(other.expectation.by) === locatorKey(subject) && sameWay(other, entry.assertion));
  });
}

/** Rule 7: the qualifying reviews decide. */
function reviewVerdict(unit: SignedInMeasureUnit, input: SignedInMeasureProofInput): SignedInMeasureProof | undefined {
  const mine = (input.reviews ?? []).filter((review) => review.claimId === unit.claimId);
  const wanted = [...unit.checkIds].sort().join(",");
  const qualifying = mine.flatMap((review) => (review.status === "reviewed" && review.policyId === input.policy.id && !input.notReviewers.includes(review.reviewerId) && [...new Set(review.checkIds)].sort().join(",") === wanted ? [review] : []));
  if (qualifying.some((review) => review.verdict === "disagrees")) return verdict("not_proven", "review_disagrees");
  if (new Set(qualifying.map((review) => review.reviewerId)).size >= input.policy.review.reviewsRequired) return undefined;
  if (mine.some((review) => review.status === "not_set_up")) return verdict("couldnt_check", "review_not_set_up");
  return mine.some((review) => review.status === "gave_up") ? verdict("couldnt_check", "review_gave_up") : verdict("couldnt_check", "review_not_asked");
}

/** The proof of one requirement from the two sides of one signed-in measure run. Pure. See the top of this file for the seven rules. */
export function signedInMeasureProofOf(input: SignedInMeasureProofInput): SignedInMeasureProof {
  const { unit } = input;
  if (unit === undefined) return verdict("couldnt_check", "check_shape");
  const blocked = sidesVerdict(input, unit);
  if (blocked !== undefined) return blocked;
  const judged: Judged[] = unit.assertions.map((assertion) => {
    const before = judgeSide(assertion, input.base, input.policy);
    const after = judgeSide(assertion, input.candidate, input.policy);
    return { assertion, before: before.judgement, after: after.judgement, canary: after.canary };
  });
  const witnesses = witnessesOf(judged, input.policy);
  if (!Array.isArray(witnesses)) return witnesses;
  const carrying = contrasted(witnesses, unit);
  if (carrying.length === 0) return verdict("not_proven", "no_role_contrast");
  const review = reviewVerdict(unit, input);
  if (review !== undefined) return review;
  return { ...verdict("proven", "proven"), checkIds: [...new Set(carrying.map((entry) => entry.assertion.checkId))] };
}

/** What lane BV4's reviewer is sent for a signed-in measure unit: BV1's review input, each check and each read with its role. Numbers, enums and the plan's own words only. */
export function signedInMeasureReviewInputOf(input: { unit: SignedInMeasureUnit; checks: readonly SignedInMeasureCheck[]; base: SignedInMeasureSide; candidate: SignedInMeasureSide; policy: PageMeasurePolicy }): PageMeasureReviewInput {
  const linked = input.checks.filter((check) => input.unit.checkIds.includes(check.id));
  return {
    schemaVersion: "page-measure-review-input/v1", policyId: input.policy.id, claimId: input.unit.claimId, requirement: input.unit.claimText,
    checks: linked.map((check) => ({ id: check.id, role: check.role, route: check.route, viewport: pageViewportSizeOf(check.viewport, input.policy), steps: check.steps, expect: check.expect })),
    measured: input.unit.assertions.flatMap((assertion) => {
      const before = input.base.roles[assertion.role]?.measures[assertion.id];
      const after = input.candidate.roles[assertion.role]?.measures[assertion.id];
      const viewport = after?.viewport ?? before?.viewport;
      if (viewport === undefined) return [];
      return [{ id: assertion.id, role: assertion.role, viewport, before: before?.side ?? NOT_RUN, after: after?.side ?? NOT_RUN, ...(after?.canary === undefined ? {} : { canary: after.canary }) }];
    }),
  };
}
