import { SCENARIO_PROOF_WORDS, scenarioProofOf, type ScenarioProofInput, type ScenarioProofReason, type ScenarioProofResult } from "./scenario-proof.js";
import { testRequirementProofOf, testRequirementSentence, type TestRequirementInput, type TestRequirementReason } from "./test-requirement-proof.js";
import type { SignInMark } from "./sign-in-mark.js";
import type { TestReviewOutcome } from "./test-review-verdict.js";
import { signedInProofWords, type SignedInProofReason } from "./signed-in-plan.js";
import { PAGE_CHECK_PROOF_WORDS, type PageCheckProofReason, type PageCheckProofResult } from "./page-checks.js";

/**
 * One rule for what proves a requirement, over the kinds of evidence that can carry it: a test in the task's own change (`test-requirement-proof.ts`), a browser or API scenario
 * (`scenario-proof.ts`) a signed-out page check (`page-checks.ts`, rung 2) and a signed-in page check (`signed-in-plan.ts`, rung 3). A pure function. The kinds are judged by their own rules; this only puts their verdicts together, per claim:
 *
 *  THE WEAKEST WINS (owner 2026-12-10). A claim is only as proven as its weakest evidence, and every kind linked to it is heard:
 *  - Any evidence that FAILED fails the claim: a pass of another kind never covers it.
 *  - Otherwise any evidence that is "checked, not proven" (a measurement that came out against it) keeps the claim from Proven: a proving test beside a scenario that only shows something is absent is NOT Proven.
 *  - Otherwise any evidence that "could not check" keeps it from Proven, and says so.
 *  - Only when every kind linked to the claim proves it is the claim Proven (and it says which kinds).
 *
 * Words are the fixed sentences of the kind that decided the claim. A claim no evidence is linked to has no verdict here.
 */

export type RequirementEvidenceKind = "test" | "scenario" | "page" | "signed_in";
export type RequirementProofReason = TestRequirementReason | ScenarioProofReason | PageCheckProofReason | SignedInProofReason;

export interface RequirementProofVerdict {
  claimId: string;
  result: ScenarioProofResult;
  reason: RequirementProofReason;
  /** The kind whose verdict is shown. */
  kind: RequirementEvidenceKind;
  /** Every kind that proves the claim; empty unless `result` is `proven`. */
  provenBy: RequirementEvidenceKind[];
  /** The independent review of Rovara's test, when the verdict of the test kind rests on one (kept on the proof record). */
  review?: TestReviewOutcome | undefined;
  /** Set when the signed-in check that proves the claim signed in through a Rovara stand-in for a hosted service: the claim is then proven by the weaker `browser-signed-in-standin`. */
  signIn?: SignInMark | undefined;
}

export interface RequirementProofInput {
  tests?: TestRequirementInput | undefined;
  scenarios?: ScenarioProofInput | undefined;
  /** Rung 2: the verdicts of the plan's signed-out page checks (`pageCheckProofOf`), one per claim a check is linked to. They use the same four results, so they are ranked by the same weakest-wins rule. */
  pages?: readonly { claimId: string; result: PageCheckProofResult; reason: PageCheckProofReason }[] | undefined;
  /** Rung 3: the verdicts of the plan's signed-in page checks (`signedInRequirementProofOf`), ranked by the same weakest-wins rule. A requirement that needed one and has none is "could not check" there, never missing. */
  signedIn?: readonly { claimId: string; result: PageCheckProofResult; reason: SignedInProofReason; signIn?: SignInMark | undefined }[] | undefined;
}

/** Higher is weaker: the weakest result of a claim's evidence is the claim's. A measurement against the claim (checked, not proven) outranks "could not check", which says nothing about the claim. */
const WEAKNESS: Readonly<Record<ScenarioProofResult, number>> = { failed: 3, checked_not_proven: 2, could_not_check: 1, proven: 0 };

/** The fixed sentence of a verdict. */
export function requirementProofWords(verdict: Pick<RequirementProofVerdict, "kind" | "reason" | "review">): string {
  if (verdict.kind === "signed_in") return signedInProofWords(verdict.reason as SignedInProofReason);
  if (verdict.kind === "page") return PAGE_CHECK_PROOF_WORDS[verdict.reason as PageCheckProofReason];
  return verdict.kind === "test" ? testRequirementSentence({ reason: verdict.reason as TestRequirementReason, review: verdict.review }) : SCENARIO_PROOF_WORDS[verdict.reason as ScenarioProofReason];
}

/** The verdicts of every kind, per claim, in the order the claims first appear (tests first, then scenarios, then page checks, then signed-in checks). */
export function requirementProofOf(input: RequirementProofInput): RequirementProofVerdict[] {
  const candidates = [
    ...(input.tests === undefined ? [] : testRequirementProofOf(input.tests).map((verdict) => ({ claimId: verdict.claimId, result: verdict.result, reason: verdict.reason, kind: "test" as const, review: verdict.review, signIn: undefined }))),
    ...(input.scenarios === undefined ? [] : scenarioProofOf(input.scenarios).map((verdict) => ({ claimId: verdict.claimId, result: verdict.result, reason: verdict.reason, kind: "scenario" as const, review: undefined, signIn: undefined }))),
    ...(input.pages ?? []).map((verdict) => ({ claimId: verdict.claimId, result: verdict.result, reason: verdict.reason, kind: "page" as const, review: undefined, signIn: undefined })),
    ...(input.signedIn ?? []).map((verdict) => ({ claimId: verdict.claimId, result: verdict.result, reason: verdict.reason, kind: "signed_in" as const, review: undefined, signIn: verdict.signIn })),
  ];
  const order = [...new Set(candidates.map((candidate) => candidate.claimId))];
  return order.map((claimId) => {
    const own = candidates.filter((candidate) => candidate.claimId === claimId);
    // The weakest reading is the claim's: a failure, then a measurement against it, then "could not check". Ties keep the first (tests, then scenarios, then page checks, then signed-in checks), so the words are stable.
    const weakest = own.reduce((top, next) => (WEAKNESS[next.result] > WEAKNESS[top.result] ? next : top));
    const standIn = weakest.result === "proven" ? own.find((candidate) => candidate.kind === "signed_in" && candidate.signIn?.by === "standin")?.signIn : undefined;
    return { claimId: weakest.claimId, result: weakest.result, reason: weakest.reason, kind: weakest.kind, review: weakest.review, ...(standIn === undefined ? {} : { signIn: standIn }), provenBy: weakest.result === "proven" ? own.map((candidate) => candidate.kind) : [] };
  });
}
